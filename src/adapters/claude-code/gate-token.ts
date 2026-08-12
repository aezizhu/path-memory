/**
 * Confirmation gate-token（CC adapter 计划 §Confirmation gate-token 握手）。
 *
 * CC 的用户批准发生在工具执行**前**（PreToolUse permissionDecision:"ask"），
 * 而 governance 在执行**中**调 ConfirmationPort.confirm——本模块是两者的
 * 桥接凭据：
 * - PreToolUse 对高危集合预计算确认体并写单次使用 token
 *   （`{storageRoot}/runtime/cc-gates/<sha256(session_id+canonicalJson(tool_input))>.json`，
 *   0600，TTL 600s）；
 * - MCP server 内 CcConfirmation 重算输入 hash、原子消费匹配 token
 *   （rename-then-read：rename 成功者独占认领，竞争输者拿 ENOENT）→ approved；
 * - 无 token／过期 → denied（用户删 hook 也 fail closed——零信任 hook 存在性）；
 * - TOCTOU（ask 时刻与执行时刻内容漂移）由治理层 CAS baseRevision 关闭。
 *
 * token 在 ask 发出时写入（CC 无"批准后"hook 事件可用）：用户拒绝弹窗时
 * CC 不发起工具调用，残留 token 由 TTL（600s）＋单次使用收敛；每次同参
 * 重试都会重新经过 PreToolUse ask，用户始终握有决定权。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, nowSingaporeIso } from "../../storage/registry/atomic-file.js";

/** gate token TTL：签发后最长有效时长（计划 §Confirmation：10min）。 */
export const CC_GATE_TTL_MS = 600_000;

/** 单次清扫的删除上限（有界承诺，同 session-state 清扫）。 */
export const CC_GATE_SWEEP_MAX_DELETES = 200;

export function ccGatesDir(storageRoot: string): string {
  return path.join(storageRoot, "runtime", "cc-gates");
}

/**
 * 确定性 JSON 序列化：对象键排序（递归）、数组保序、undefined 折叠为
 * null。两端（hook 的 tool_input 与 MCP 的 arguments）对同一调用参数
 * 必须算出同一 hash——键序不可依赖宿主传递顺序。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  // function／symbol 等不可序列化值：与 JSON.stringify 语义对齐折叠为 null。
  return "null";
}

/** 工具入参 hash（MCP 侧消费匹配依据；不含 session_id——MCP 内无 session）。 */
export function gateInputHash(toolInput: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(canonicalJson(toolInput)).digest("hex");
}

/** token 文件名 key＝sha256(session_id＋canonicalJson(tool_input))。 */
export function gateKey(sessionId: string, toolInput: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(`${sessionId}${canonicalJson(toolInput)}`).digest("hex");
}

export function gateTokenPath(
  storageRoot: string,
  sessionId: string,
  toolInput: Record<string, unknown>,
): string {
  return path.join(ccGatesDir(storageRoot), `${gateKey(sessionId, toolInput)}.json`);
}

export interface CcGateToken {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  /** sha256(canonicalJson(tool_input))——消费侧重算比对。 */
  readonly inputHash: string;
  /** 签发时判定的高危动作（审计与调试用；消费匹配只看 inputHash）。 */
  readonly action: string;
  /**
   * 用户批准的那份 diff 所依据的层与 revision（gate-preview 的 GatePin）。
   * 消费侧比对当前 revision，不一致即拒绝——批准与执行之间该层被并发写入
   * 时，已批准的 diff 不再描述将要发生的变更（TOCTOU 闭合点）。
   * null＝该动作不改记忆层内容（export／rebind／accept），无漂移语义。
   */
  readonly pin: { readonly layer: "master" | "workspace"; readonly revision: number } | null;
  readonly issuedAt: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

/** 签发 token（0600 原子写；同 key 重发＝覆盖，最新 ask 为准）。 */
export function issueGateToken(
  storageRoot: string,
  sessionId: string,
  toolInput: Record<string, unknown>,
  action: string,
  epochMs: number = Date.now(),
  pin: CcGateToken["pin"] = null,
): CcGateToken {
  const token: CcGateToken = {
    schemaVersion: 1,
    sessionId,
    inputHash: gateInputHash(toolInput),
    action,
    pin,
    issuedAt: nowSingaporeIso(epochMs),
    issuedAtMs: epochMs,
    expiresAtMs: epochMs + CC_GATE_TTL_MS,
  };
  atomicWriteFileSync(gateTokenPath(storageRoot, sessionId, toolInput), `${JSON.stringify(token, null, 2)}\n`);
  return token;
}

function readTokenFile(filePath: string): CcGateToken | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<CcGateToken>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.sessionId !== "string" ||
      typeof parsed.inputHash !== "string" ||
      typeof parsed.action !== "string" ||
      typeof parsed.issuedAtMs !== "number" ||
      typeof parsed.expiresAtMs !== "number"
    ) {
      return null;
    }
    // pin 缺失／畸形一律折叠为 null 前必须先确认它不是"本应有 pin 却被
    // 篡改掉"——但 token 文件在 0700 根下且单次使用，此处按结构校验：
    // 非 null 时必须是完整 pin，否则整个 token 判废（fail closed）。
    if (parsed.pin !== undefined && parsed.pin !== null) {
      const pin = parsed.pin as Partial<NonNullable<CcGateToken["pin"]>>;
      if ((pin.layer !== "master" && pin.layer !== "workspace") || typeof pin.revision !== "number") {
        return null;
      }
    }
    return { ...(parsed as CcGateToken), pin: parsed.pin ?? null };
  } catch {
    return null;
  }
}

export type GateConsumeResult =
  | { readonly consumed: true; readonly token: CcGateToken }
  | { readonly consumed: false; readonly reason: "no-token" | "expired" };

/**
 * 原子消费匹配 token（单次使用）。
 *
 * MCP server 内没有 session_id，无法重建文件名——扫描 cc-gates/ 目录，
 * 以重算的 inputHash 匹配候选；命中后 rename-then-read 认领：
 * rename 是同目录原子操作，成功者独占（并发竞争的输者拿 ENOENT 继续），
 * 随后以认领文件的回读内容为权威复验 hash 与 TTL。目录条目数受
 * TTL＋单次使用＋清扫共同约束，扫描恒小。
 */
export function consumeGateToken(
  storageRoot: string,
  toolInput: Record<string, unknown>,
  now: number = Date.now(),
): GateConsumeResult {
  const dir = ccGatesDir(storageRoot);
  const inputHash = gateInputHash(toolInput);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { consumed: false, reason: "no-token" };
  }
  let sawExpired = false;
  for (const entry of entries) {
    // "." 前缀＝进行中的认领文件／临时文件，不参与匹配。
    if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
    const filePath = path.join(dir, entry.name);
    const peek = readTokenFile(filePath);
    if (peek === null || peek.inputHash !== inputHash) continue;
    if (now > peek.expiresAtMs) {
      sawExpired = true;
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // 过期清理失败不影响判定。
      }
      continue;
    }
    const claimPath = path.join(
      dir,
      `.claim-${entry.name}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
    );
    try {
      fs.renameSync(filePath, claimPath);
    } catch {
      // 竞争输者（另一进程已认领）：继续扫其余候选。
      continue;
    }
    try {
      // 认领后的回读为权威（peek 与 rename 之间文件可能被同 key 重发覆盖）。
      const token = readTokenFile(claimPath);
      if (token === null || token.inputHash !== inputHash) continue;
      if (now > token.expiresAtMs) {
        sawExpired = true;
        continue;
      }
      return { consumed: true, token };
    } finally {
      try {
        fs.rmSync(claimPath, { force: true });
      } catch {
        // 认领文件残留由 TTL 清扫收敛。
      }
    }
  }
  return { consumed: false, reason: sawExpired ? "expired" : "no-token" };
}

export interface GateSweepOptions {
  readonly now?: number;
  readonly maxDeletes?: number;
}

/**
 * TTL 清扫（过期 token、损坏文件与残留认领文件）。绝不抛出；返回删除数。
 * 损坏／认领残留按 mtime 超龄判定（内容不可信时的唯一依据）。
 */
export function sweepExpiredGateTokens(storageRoot: string, options: GateSweepOptions = {}): number {
  const now = options.now ?? Date.now();
  const maxDeletes = options.maxDeletes ?? CC_GATE_SWEEP_MAX_DELETES;
  const dir = ccGatesDir(storageRoot);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let deleted = 0;
  for (const entry of entries) {
    if (deleted >= maxDeletes) break;
    if (!entry.isFile()) continue;
    const filePath = path.join(dir, entry.name);
    try {
      const token = entry.name.startsWith(".") ? null : readTokenFile(filePath);
      const expired =
        token !== null
          ? now > token.expiresAtMs
          : now - fs.statSync(filePath).mtimeMs > CC_GATE_TTL_MS;
      if (expired) {
        fs.rmSync(filePath, { force: true });
        deleted += 1;
      }
    } catch {
      // 单文件失败跳过，继续扫其余。
    }
  }
  return deleted;
}
