/**
 * CC 会话小状态（CC adapter 计划 §一段话架构：仅有的新状态用
 * `{storageRoot}/runtime/cc-sessions/` 下 0600 小文件解决）。
 *
 * CC hooks 是无状态进程外调用，跨 hook 进程需要转递的只有三样：
 * - ADR-11 core 快照（SessionStart／受控刷新拍摄，UserPromptSubmit 判定
 *   shouldRefreshCore 用）——按 session_id 一文件；
 * - lastUserPrompt（写入意图启发式 §6.8；MCP server 无法收到 prompt，
 *   经 cwd-hash 文件转递；并发同 cwd 会话最坏降级为 proposal，安全方向）；
 * - gate token（CC-3，另立 cc-gates/ 目录，不在本模块）。
 *
 * 权限沿用 storage/permissions 治理值（目录 0700、文件 0600——
 * atomicWriteFileSync 的 temp 0600＋mkdir 0700 天然满足）；损坏／缺失
 * 一律容错为 null（fail-safe：快照缺失 → 下一 turn 全量重注入核心段）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CoreContextSnapshot } from "../../core/domain/memory-types.js";
import { atomicWriteFileSync, nowSingaporeIso } from "../../storage/registry/atomic-file.js";

/** 会话状态 TTL：superseded 会话文件最长滞留时长（清扫依据 mtime）。 */
export const CC_SESSION_STATE_TTL_MS = 14 * 24 * 3_600_000;

/** 单次清扫的删除上限（SessionEnd 有界承诺：绝不无限阻塞退出）。 */
export const CC_SESSION_SWEEP_MAX_DELETES = 200;

export function ccSessionsDir(storageRoot: string): string {
  return path.join(storageRoot, "runtime", "cc-sessions");
}

/** 文件名安全化：白名单直用，其余（含 ".."）折叠为 sha256 前缀。 */
function safeKey(raw: string): string {
  if (/^[A-Za-z0-9._-]{1,80}$/.test(raw) && raw !== "." && raw !== "..") return raw;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

function cwdHash(cwd: string): string {
  return crypto.createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 16);
}

export function sessionSnapshotPath(storageRoot: string, sessionId: string): string {
  return path.join(ccSessionsDir(storageRoot), `session-${safeKey(sessionId)}.json`);
}

export function lastPromptPath(storageRoot: string, cwd: string): string {
  return path.join(ccSessionsDir(storageRoot), `prompt-${cwdHash(cwd)}.json`);
}

export interface CcSessionSnapshotFile {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly cwd: string;
  readonly snapshot: CoreContextSnapshot;
  readonly updatedAt: string;
}

export interface CcLastPromptFile {
  readonly schemaVersion: 1;
  readonly sessionId: string | null;
  readonly cwd: string;
  readonly prompt: string;
  readonly updatedAt: string;
}

export function saveSessionSnapshot(
  storageRoot: string,
  sessionId: string,
  cwd: string,
  snapshot: CoreContextSnapshot,
  epochMs: number = Date.now(),
): void {
  const file: CcSessionSnapshotFile = {
    schemaVersion: 1,
    sessionId,
    cwd,
    snapshot,
    updatedAt: nowSingaporeIso(epochMs),
  };
  atomicWriteFileSync(sessionSnapshotPath(storageRoot, sessionId), `${JSON.stringify(file, null, 2)}\n`);
}

function isCoreSnapshot(value: unknown): value is CoreContextSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.workspaceId === "string" &&
    typeof s.corePrefixText === "string" &&
    typeof s.masterRevision === "number" &&
    typeof s.workspaceRevision === "number" &&
    (s.takenAt === "session-start" || s.takenAt === "controlled-refresh")
  );
}

/** 读取 core 快照；缺失／损坏／shape 失配 → null（下一 turn 全量重注入）。 */
export function loadSessionSnapshot(
  storageRoot: string,
  sessionId: string,
): CcSessionSnapshotFile | null {
  try {
    const raw = fs.readFileSync(sessionSnapshotPath(storageRoot, sessionId), "utf-8");
    const parsed = JSON.parse(raw) as Partial<CcSessionSnapshotFile>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.sessionId !== "string" ||
      typeof parsed.cwd !== "string" ||
      typeof parsed.updatedAt !== "string" ||
      !isCoreSnapshot(parsed.snapshot)
    ) {
      return null;
    }
    return parsed as CcSessionSnapshotFile;
  } catch {
    return null;
  }
}

export function saveLastUserPrompt(
  storageRoot: string,
  cwd: string,
  sessionId: string | null,
  prompt: string,
  epochMs: number = Date.now(),
): void {
  const file: CcLastPromptFile = {
    schemaVersion: 1,
    sessionId,
    cwd,
    prompt,
    updatedAt: nowSingaporeIso(epochMs),
  };
  atomicWriteFileSync(lastPromptPath(storageRoot, cwd), `${JSON.stringify(file, null, 2)}\n`);
}

export function loadLastUserPrompt(storageRoot: string, cwd: string): CcLastPromptFile | null {
  try {
    const raw = fs.readFileSync(lastPromptPath(storageRoot, cwd), "utf-8");
    const parsed = JSON.parse(raw) as Partial<CcLastPromptFile>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.cwd !== "string" ||
      typeof parsed.prompt !== "string" ||
      typeof parsed.updatedAt !== "string" ||
      !(typeof parsed.sessionId === "string" || parsed.sessionId === null)
    ) {
      return null;
    }
    return parsed as CcLastPromptFile;
  } catch {
    return null;
  }
}

/**
 * SessionEnd dispose：删除本会话快照；prompt 文件按 cwd 共享，仅当仍
 * 归属本会话（sessionId 匹配）才删——绝不误删并发同 cwd 会话的转递。
 */
export function removeSessionState(storageRoot: string, sessionId: string, cwd: string | null): void {
  try {
    fs.rmSync(sessionSnapshotPath(storageRoot, sessionId), { force: true });
  } catch {
    // dispose 路径不抛错。
  }
  if (cwd === null) return;
  try {
    const prompt = loadLastUserPrompt(storageRoot, cwd);
    if (prompt !== null && prompt.sessionId === sessionId) {
      fs.rmSync(lastPromptPath(storageRoot, cwd), { force: true });
    }
  } catch {
    // 同上。
  }
}

export interface SweepOptions {
  readonly ttlMs?: number;
  readonly now?: number;
  readonly maxDeletes?: number;
}

/**
 * TTL 清扫（mtime 超龄的会话文件；有界：单次最多 maxDeletes 个删除）。
 * 绝不抛出——清扫失败不影响 hook 主路径。返回实际删除数（测试断言用）。
 */
export function sweepExpiredSessionState(storageRoot: string, options: SweepOptions = {}): number {
  const ttlMs = options.ttlMs ?? CC_SESSION_STATE_TTL_MS;
  const now = options.now ?? Date.now();
  const maxDeletes = options.maxDeletes ?? CC_SESSION_SWEEP_MAX_DELETES;
  const dir = ccSessionsDir(storageRoot);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let deleted = 0;
  for (const entry of entries) {
    if (deleted >= maxDeletes) break;
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const filePath = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(filePath);
      if (now - stat.mtimeMs > ttlMs) {
        fs.rmSync(filePath, { force: true });
        deleted += 1;
      }
    } catch {
      // 单文件失败跳过，继续扫其余。
    }
  }
  return deleted;
}
