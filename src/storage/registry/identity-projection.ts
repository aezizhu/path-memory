/**
 * 两步投影协议（02-架构方案 §6.3）与 workspace.json 元数据读写。
 *
 * workspace 层是 `agentName` 等公开投影字段的权威，Registry 仅为派生投影：
 * - 第一步：持 workspace 锁写 workspace 层（bump revision；identityRevision
 *   仅在公开投影字段实际变更时递增，普通内容写入不影响它）；
 * - 第二步：持 Registry 锁把公开字段投影到 Registry，并记录
 *   `sourceRevision`＝投影时的 identityRevision。
 * 两步之间崩溃导致的失配由 §9.4 第 4 条 projection-repair 在加载／doctor
 * 时以 workspace 为权威重放（见 registry-store.ts）。
 */
import fs from "node:fs";
import path from "node:path";
import type { AtomicLockLease } from "../locks/atomic-lock-coordinator.js";
import type { IdentityRevision, WorkspaceId } from "../../core/domain/ids.js";
import type { WorkspaceMeta } from "../../core/domain/workspace-memory.js";
import type { WorkspaceState } from "../../core/domain/workspace-identity.js";
import type { RegistryLayout } from "./registry-paths.js";
import { workspaceLockKey } from "./registry-paths.js";
import { appendAuditLineSync, atomicWriteFileSync, nowSingaporeIso, sha256Hex } from "./atomic-file.js";

/** 公开投影字段（§6.3 封闭列表：agentName／displayName／publicRole／state）。 */
export interface PublicIdentityFields {
  readonly agentName: string;
  readonly displayName: string;
  readonly publicRole: string;
  readonly state: WorkspaceState;
}

/** 身份写请求：公开字段可选变更＋可选 IDENTITY.md 正文。 */
export interface IdentityChange {
  readonly agentName?: string;
  readonly displayName?: string;
  readonly publicRole?: string;
  readonly state?: WorkspaceState;
  /** 提供时同步写 IDENTITY.md（内容变更本身不 bump identityRevision）。 */
  readonly identityMarkdown?: string;
}

const WORKSPACE_META_SCHEMA_VERSION = 1;

export function readWorkspaceMeta(layout: RegistryLayout, workspaceId: string): WorkspaceMeta | null {
  let raw: string;
  try {
    raw = fs.readFileSync(layout.workspaceMetaPath(workspaceId), "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as WorkspaceMeta;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !Number.isInteger(parsed.revision) ||
      !Number.isInteger(parsed.identityRevision) ||
      typeof parsed.agentName !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeWorkspaceMetaFile(layout: RegistryLayout, meta: WorkspaceMeta): void {
  atomicWriteFileSync(
    layout.workspaceMetaPath(meta.workspaceId),
    `${JSON.stringify(meta, null, 2)}\n`,
  );
}

/**
 * 注册时创建 workspace 元数据骨架（identityRevision 0，与 Registry
 * 初始 sourceRevision 0 对齐）。已存在则原样返回，幂等。
 */
export function ensureWorkspaceMeta(
  layout: RegistryLayout,
  workspaceId: WorkspaceId,
  fields: PublicIdentityFields,
  epochMs: number = Date.now(),
): WorkspaceMeta {
  const existing = readWorkspaceMeta(layout, workspaceId);
  if (existing) return existing;
  const dir = layout.workspaceDir(workspaceId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const emptyHash = sha256Hex("");
  const now = nowSingaporeIso(epochMs);
  const meta: WorkspaceMeta = {
    schemaVersion: WORKSPACE_META_SCHEMA_VERSION,
    workspaceId,
    revision: 0,
    identityRevision: 0,
    hashes: { "IDENTITY.md": emptyHash, "MEMORY.md": emptyHash, "DECISIONS.md": emptyHash },
    agentName: fields.agentName,
    displayName: fields.displayName,
    publicRole: fields.publicRole,
    state: fields.state,
    createdAt: now,
    updatedAt: now,
  };
  writeWorkspaceMetaFile(layout, meta);
  return meta;
}

export interface IdentityWriteResult {
  readonly meta: WorkspaceMeta;
  /** 公开投影字段是否实际变更（决定 identityRevision 是否递增）。 */
  readonly publicFieldsChanged: boolean;
}

/**
 * 两步投影协议第一步：持 workspace 锁写 workspace 层。
 *
 * - revision 恒 +1（这是一次写入）；
 * - identityRevision 仅在公开投影字段实际变更时 +1（§6.3——普通内容写入
 *   不触发投影校验，避免假修复与审计噪音）；
 * - 审计 `workspace-identity-write`。
 *
 * 第二步（Registry 投影）由调用方随后经 RegistryStore.projectIdentity 执行；
 * 本函数返回后、第二步前崩溃即产生 §9.4 第 4 条要修复的失配。
 */
export function writeWorkspaceIdentity(
  layout: RegistryLayout,
  workspaceId: WorkspaceId,
  change: IdentityChange,
  options: {
    acquireLock: (key: string) => AtomicLockLease;
    /** §9.1 夺锁护栏：发布前校验仍持锁（缺省时退化为仅 revision 重校）。 */
    isCurrentOwner?: (key: string, token: string) => boolean;
    epochMs?: number;
  },
): IdentityWriteResult {
  const lease = options.acquireLock(workspaceLockKey(workspaceId));
  try {
    const current = readWorkspaceMeta(layout, workspaceId);
    if (!current) {
      throw new Error(`workspace.json missing for ${workspaceId}; register the workspace first`);
    }
    const nextFields: PublicIdentityFields = {
      agentName: change.agentName ?? current.agentName,
      displayName: change.displayName ?? current.displayName,
      publicRole: change.publicRole ?? current.publicRole,
      state: change.state ?? current.state,
    };
    const publicFieldsChanged =
      nextFields.agentName !== current.agentName ||
      nextFields.displayName !== current.displayName ||
      nextFields.publicRole !== current.publicRole ||
      nextFields.state !== current.state;

    const epochMs = options.epochMs ?? Date.now();

    // §9.1 fence（对齐 workspace/master store 的 isCurrentOwner 护栏）：staleMs
    // 过期的持锁者会被合法夺锁（atomic-lock-coordinator tryAcquire）。本函数
    // 无自带内容 CAS（revision 无条件 +1），故 fence 是其唯一的防丢更新护栏：
    // 若本次身份写中途被挂起而 peer 已夺锁并提交，重读磁盘 meta 会看到移动的
    // revision（或我们已不再持锁）→ 放弃，绝不覆盖 peer 的已提交 IDENTITY.md
    // ／公开投影字段。发布（IDENTITY.md 写＋meta 写）之前立即校验。
    const fenced = readWorkspaceMeta(layout, workspaceId);
    if (
      !fenced ||
      fenced.revision !== current.revision ||
      (options.isCurrentOwner && !options.isCurrentOwner(workspaceLockKey(workspaceId), lease.token))
    ) {
      throw new Error(
        `workspace identity write aborted for ${workspaceId}: lock lease taken over or ` +
          `revision moved during write (on-disk ${fenced?.revision ?? "unknown"} vs base ` +
          `${current.revision}) — re-read and retry (§9.1)`,
      );
    }

    let hashes = current.hashes;
    let mtimes = current.mtimes ?? {};
    if (change.identityMarkdown !== undefined) {
      const identityPath = path.join(layout.workspaceDir(workspaceId), "IDENTITY.md");
      atomicWriteFileSync(identityPath, change.identityMarkdown);
      hashes = { ...hashes, "IDENTITY.md": sha256Hex(change.identityMarkdown) };
      // 记录 mtime：外部编辑检测（§9.4 第 2 条）比对维度。
      mtimes = { ...mtimes, "IDENTITY.md": fs.statSync(identityPath).mtimeMs };
    }
    const meta: WorkspaceMeta = {
      ...current,
      revision: current.revision + 1,
      identityRevision: (current.identityRevision +
        (publicFieldsChanged ? 1 : 0)) as IdentityRevision,
      hashes,
      mtimes,
      ...nextFields,
      updatedAt: nowSingaporeIso(epochMs),
    };
    writeWorkspaceMetaFile(layout, meta);
    appendAuditLineSync(
      layout.auditDir,
      {
        event: "workspace-identity-write",
        workspaceId,
        revision: meta.revision,
        identityRevision: meta.identityRevision,
        publicFieldsChanged,
      },
      epochMs,
    );
    return { meta, publicFieldsChanged };
  } finally {
    lease.release();
  }
}
