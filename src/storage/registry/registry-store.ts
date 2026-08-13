/**
 * Registry Service（02-架构方案 §6.3，03-完整开发计划 Phase 3）。
 *
 * - `registry/workspaces.json`：path ↔ UUID 映射与公开 Agent 目录的唯一
 *   真相源；revision 单调递增，全部写入走 CAS（期望 revision 失配即拒绝）。
 * - 跨进程互斥：AtomicLockCoordinator（S2 vendor 模块，§9.1 锁语义），
 *   锁 key `registry`；写入采用 §9.2 原子替换协议。
 * - `registry/public-agents.json`：只读投影，在每次写事务的同一锁持有期
 *   内重建；损坏或缺失时直接从 workspaces.json 重建。
 * - §9.4 第 4 条 projection-repair：加载／doctor 时校验 sourceRevision 与
 *   workspace.json identityRevision，失配以 workspace 为权威重放并审计。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AtomicLockCoordinator } from "../locks/atomic-lock-coordinator.js";
import type { AtomicLockLease } from "../locks/atomic-lock-coordinator.js";
import { asWorkspaceId, isValidRevision } from "../../core/domain/ids.js";
import type { Revision, WorkspaceId } from "../../core/domain/ids.js";
import type {
  ForbiddenRootReason,
  PublicAgentsDocument,
  RebindPlan,
  RegistryDocument,
  ResolvedWorkspace,
  ResolverEnv,
} from "../../core/domain/registry-types.js";
import type { WorkspaceIdentity } from "../../core/domain/workspace-identity.js";
import { toPublicAgentProfile } from "../../core/domain/workspace-identity.js";
import {
  forbiddenWorkspaceRootReason,
  resolveWorkspaceMatch,
} from "../../core/services/resolver.js";
import { applyRebindToDocument } from "../../core/services/resolver-rebind.js";
import type { RebindApplyResult } from "../../core/services/resolver-rebind.js";
import { registryLayout, REGISTRY_LOCK_KEY } from "./registry-paths.js";
import type { RegistryLayout } from "./registry-paths.js";
import { createFsResolverEnv } from "./resolver-env.js";
import {
  appendAuditLineSync,
  atomicWriteFileSync,
  nowSingaporeIso,
} from "./atomic-file.js";
import type { AuditEvent } from "./atomic-file.js";
import { ensureWorkspaceMeta, readWorkspaceMeta } from "./identity-projection.js";
import type { IdentityChange } from "./identity-projection.js";
import { writeWorkspaceIdentity } from "./identity-projection.js";
import type { WorkspaceMeta } from "../../core/domain/workspace-memory.js";

const REGISTRY_SCHEMA_VERSION = 1;

export const EMPTY_REGISTRY_DOCUMENT: RegistryDocument = {
  schemaVersion: REGISTRY_SCHEMA_VERSION,
  revision: 0,
  workspaces: {},
};

/** CAS 失败：磁盘上的 revision 与期望值不符（并发写入者已先行）。 */
export class RegistryConflictError extends Error {
  constructor(
    readonly expectedRevision: Revision,
    readonly currentRevision: Revision,
  ) {
    super(
      `registry revision CAS conflict: expected ${expectedRevision}, on-disk ${currentRevision}`,
    );
    this.name = "RegistryConflictError";
  }
}

/** workspaces.json 存在但不可解析——绝不折叠成空 Registry（§6.6 同源原则）。 */
export class RegistryCorruptError extends Error {
  constructor(readonly filePath: string, cause: string) {
    super(`registry file corrupt: ${filePath}: ${cause}`);
    this.name = "RegistryCorruptError";
  }
}

export class RegistryLockTimeoutError extends Error {
  constructor(readonly lockKey: string, readonly waitedMs: number) {
    super(`timed out after ${waitedMs}ms waiting for lock "${lockKey}"`);
    this.name = "RegistryLockTimeoutError";
  }
}

/**
 * cwd 为禁止根（家目录／文件系统根）时的解析结果（§7.1 规则 2）：
 * 本会话无工作区、仅 Master 模式；resolveAndRegister 零写入返回本形态
 *（不注册、不 touch lastSeenAt、不审计——家目录会话永不改 store）。
 */
export interface NoWorkspaceResolution {
  readonly kind: "no-workspace";
  /** canonical cwd（即禁止根本身）。 */
  readonly rootPath: string;
  readonly reason: ForbiddenRootReason;
}

export interface RegistryStoreOptions {
  readonly lockCoordinator?: AtomicLockCoordinator;
  readonly env?: ResolverEnv;
  /** 锁等待上限（§9.1 等待有上限，超时明确报错）。 */
  readonly lockWaitMs?: number;
  /** lease 视为可回收的阈值（传给 AtomicLockCoordinator）。 */
  readonly lockStaleMs?: number;
  /** 时间源（测试注入）。 */
  readonly clock?: () => number;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** SQLITE_BUSY＝锁库瞬时争用（如多进程首次并发建库的 WAL 转换），可重试。 */
function isSqliteBusy(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "SQLITE_BUSY"
  );
}

/** 同步等待式锁获取（coordinator 本身是 try-acquire 语义）。 */
function acquireWithWait(
  coordinator: AtomicLockCoordinator,
  key: string,
  waitMs: number,
  staleMs: number,
): AtomicLockLease {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let lease: AtomicLockLease | null;
    try {
      lease = coordinator.tryAcquire(key, { staleMs });
    } catch (error) {
      // 锁数据库本身被并发建库／写入短暂锁住：按未获得锁处理，等待重试；
      // 其余错误（ABI 失配、损坏）如实抛出——§9.1 要求此时 fail closed。
      if (!isSqliteBusy(error)) throw error;
      lease = null;
    }
    if (lease) return lease;
    if (Date.now() >= deadline) throw new RegistryLockTimeoutError(key, waitMs);
    sleepSync(10 + Math.floor(Math.random() * 15));
  }
}

function validateDocument(raw: unknown, filePath: string): RegistryDocument {
  if (typeof raw !== "object" || raw === null) {
    throw new RegistryCorruptError(filePath, "top-level value is not an object");
  }
  const doc = raw as { schemaVersion?: unknown; revision?: unknown; workspaces?: unknown };
  if (doc.schemaVersion !== REGISTRY_SCHEMA_VERSION) {
    throw new RegistryCorruptError(filePath, `unsupported schemaVersion ${String(doc.schemaVersion)}`);
  }
  if (!isValidRevision(doc.revision)) {
    throw new RegistryCorruptError(filePath, "revision is not a non-negative integer");
  }
  if (typeof doc.workspaces !== "object" || doc.workspaces === null || Array.isArray(doc.workspaces)) {
    throw new RegistryCorruptError(filePath, "workspaces is not an object");
  }
  for (const [id, entry] of Object.entries(doc.workspaces as Record<string, unknown>)) {
    if (!asWorkspaceId(id)) {
      throw new RegistryCorruptError(filePath, `workspace key is not a UUID: ${id}`);
    }
    const e = entry as Partial<WorkspaceIdentity> | null;
    if (
      typeof e !== "object" ||
      e === null ||
      typeof e.canonicalPath !== "string" ||
      typeof e.agentName !== "string" ||
      !Number.isInteger(e.sourceRevision)
    ) {
      throw new RegistryCorruptError(filePath, `workspace entry malformed: ${id}`);
    }
  }
  return raw as RegistryDocument;
}

/** 注册时的默认公开字段：agentName／displayName 取目录名，权威后续归 workspace 层。 */
function defaultPublicFields(rootPath: string): {
  agentName: string;
  displayName: string;
  publicRole: string;
  state: "active";
} {
  const base = path.basename(rootPath) || rootPath;
  return { agentName: base, displayName: base, publicRole: "", state: "active" };
}

export class RegistryStore {
  readonly layout: RegistryLayout;
  readonly env: ResolverEnv;
  private readonly locks: AtomicLockCoordinator;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;
  private readonly clock: () => number;

  constructor(storageRoot: string, options: RegistryStoreOptions = {}) {
    this.layout = registryLayout(storageRoot);
    this.env = options.env ?? createFsResolverEnv();
    this.locks = options.lockCoordinator ?? AtomicLockCoordinator.shared(this.layout.locksDbPath);
    this.lockWaitMs = options.lockWaitMs ?? 10_000;
    this.lockStaleMs = options.lockStaleMs ?? 30_000;
    this.clock = options.clock ?? Date.now;
  }

  /** 无锁快照读取；文件缺失＝空 Registry，损坏＝显式抛错（不折叠为空）。 */
  load(): RegistryDocument {
    let raw: string;
    try {
      raw = fs.readFileSync(this.layout.workspacesJsonPath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_REGISTRY_DOCUMENT;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new RegistryCorruptError(this.layout.workspacesJsonPath, String(error));
    }
    return validateDocument(parsed, this.layout.workspacesJsonPath);
  }

  loadPublicAgents(): PublicAgentsDocument | null {
    try {
      return JSON.parse(
        fs.readFileSync(this.layout.publicAgentsJsonPath, "utf-8"),
      ) as PublicAgentsDocument;
    } catch {
      // 投影损坏／缺失不致命：真相源是 workspaces.json，下次写事务重建。
      return null;
    }
  }

  /** 在 Registry 锁内执行 fn（§9.1 锁粒度：Registry 全局一把）。 */
  withRegistryLock<T>(fn: () => T): T {
    const lease = acquireWithWait(this.locks, REGISTRY_LOCK_KEY, this.lockWaitMs, this.lockStaleMs);
    try {
      return fn();
    } finally {
      lease.release();
    }
  }

  acquireLock(key: string): AtomicLockLease {
    return acquireWithWait(this.locks, key, this.lockWaitMs, this.lockStaleMs);
  }

  /**
   * CAS 保存（必须已持 Registry 锁）：磁盘 revision ≠ expectedRevision 即抛
   * RegistryConflictError；成功后 revision＝expected+1，并在同一锁持有期内
   * 重建 public-agents.json、追加审计。
   */
  private saveLocked(
    next: RegistryDocument,
    expectedRevision: Revision,
    auditEvents: readonly AuditEvent[],
  ): RegistryDocument {
    const onDisk = this.load();
    if (onDisk.revision !== expectedRevision) {
      throw new RegistryConflictError(expectedRevision, onDisk.revision);
    }
    const saved: RegistryDocument = { ...next, revision: expectedRevision + 1 };
    atomicWriteFileSync(this.layout.workspacesJsonPath, `${JSON.stringify(saved, null, 2)}\n`);
    this.rebuildPublicProjectionLocked(saved);
    const epochMs = this.clock();
    for (const event of auditEvents) {
      appendAuditLineSync(this.layout.auditDir, event, epochMs);
    }
    return saved;
  }

  /** 从 workspaces.json 重建 public-agents.json（只读投影，仅公开字段）。 */
  private rebuildPublicProjectionLocked(doc: RegistryDocument): void {
    const agents = Object.entries(doc.workspaces)
      .map(([id, identity]) => toPublicAgentProfile(id, identity))
      .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
    const projection: PublicAgentsDocument = {
      schemaVersion: REGISTRY_SCHEMA_VERSION,
      registryRevision: doc.revision,
      agents,
    };
    atomicWriteFileSync(this.layout.publicAgentsJsonPath, `${JSON.stringify(projection, null, 2)}\n`);
  }

  /** 通用写事务：锁内 load → mutate → CAS 保存。mutate 返回 null＝无变更。 */
  update(
    mutate: (doc: RegistryDocument) => { doc: RegistryDocument; audit: readonly AuditEvent[] } | null,
  ): RegistryDocument {
    return this.withRegistryLock(() => {
      const current = this.load();
      const out = mutate(current);
      if (!out) return current;
      return this.saveLocked(out.doc, current.revision, out.audit);
    });
  }

  /**
   * 会话入口：解析 cwd 并注册／触达（§6.2 全算法）。
   *
   * 全程持 Registry 锁并以锁内最新快照重跑匹配，保证 N 个并发进程对同一
   * 新路径注册收敛为单一 UUID（Phase 3 必测边界：10 并发注册进程）。
   * fs-identity 命中（同卷 rename）不改写 Registry——路径更新须经
   * `/memory-rebind` 确认（needsRebindConfirmation=true）。
   *
   * 禁止根 cwd（§7.1 规则 2）在取锁前早退 NoWorkspaceResolution：
   * 判定只依赖 canonical cwd 与 homedir，不依赖 Registry 快照——
   * 家目录会话零锁、零写入、零触达。
   */
  resolveAndRegister(cwd: string): ResolvedWorkspace | NoWorkspaceResolution {
    const canonical = this.env.canonicalize(cwd);
    const forbidden = forbiddenWorkspaceRootReason(canonical, this.env);
    if (forbidden) {
      return { kind: "no-workspace", rootPath: canonical, reason: forbidden };
    }
    return this.withRegistryLock(() => {
      const doc = this.load();
      const match = resolveWorkspaceMatch(cwd, doc, this.env);
      if (match.kind === "no-workspace") {
        // 防御分支（早退已覆盖 cwd 情形）：同样零写入直接返回。
        return { kind: "no-workspace", rootPath: match.rootPath, reason: match.reason };
      }
      const epochMs = this.clock();
      const now = nowSingaporeIso(epochMs);

      if (match.kind === "fs-identity") {
        return {
          kind: "workspace",
          workspaceId: match.workspaceId,
          rootPath: match.rootPath,
          matchedBy: "fs-identity",
          isNew: false,
          needsRebindConfirmation: true,
          rebindProposal: {
            newPath: match.rootPath,
            reason: "fs-identity-moved",
            candidates: [
              {
                workspaceId: match.workspaceId,
                registeredPath: match.staleRegisteredPath,
                registeredPathExists: this.env.pathExists(match.staleRegisteredPath),
                via: "fs-identity",
              },
            ],
          },
        } satisfies ResolvedWorkspace;
      }

      if (match.kind === "new") {
        const workspaceId = asWorkspaceId(randomUUID());
        if (!workspaceId) throw new Error("randomUUID produced a non-UUID value");
        const fields = defaultPublicFields(match.rootPath);
        const gitRoot = this.env.gitRootOf(match.rootPath);
        const remoteHash = gitRoot ? this.env.gitRemoteHashOf(gitRoot) : null;
        const rawResolved = path.resolve(cwd);
        const identity: WorkspaceIdentity = {
          canonicalPath: match.rootPath,
          // 保留用户可读原路径作 alias（仅当与 canonical 不同且指向同一 root）。
          aliases: rawResolved !== match.rootPath && this.env.canonicalize(cwd) === match.rootPath
            ? [rawResolved]
            : [],
          fsIdentity: this.env.fsIdentityOf(match.rootPath),
          gitIdentity: gitRoot && remoteHash ? { root: gitRoot, remoteHash } : null,
          agentName: fields.agentName,
          sourceRevision: 0,
          displayName: fields.displayName,
          publicRole: fields.publicRole,
          createdAt: now,
          lastSeenAt: now,
          state: fields.state,
        };
        // workspace 层元数据骨架先落地（identityRevision 0 与 sourceRevision 0 对齐）。
        ensureWorkspaceMeta(this.layout, workspaceId, fields, epochMs);
        this.saveLocked(
          { ...doc, workspaces: { ...doc.workspaces, [workspaceId]: identity } },
          doc.revision,
          [{ event: "workspace-register", workspaceId, canonicalPath: match.rootPath }],
        );
        return {
          kind: "workspace",
          workspaceId,
          rootPath: match.rootPath,
          matchedBy: "new",
          isNew: true,
          needsRebindConfirmation: false,
          rebindProposal: match.rebindProposal,
        } satisfies ResolvedWorkspace;
      }

      // exact／ancestor／git-root：触达 lastSeenAt；exact 且 inode 变化
      //（路径消失后重建）时刷新 fsIdentity，身份（UUID）保持稳定。
      const existing = doc.workspaces[match.workspaceId]!;
      let nextIdentity: WorkspaceIdentity = { ...existing, lastSeenAt: now };
      const audit: AuditEvent[] = [];
      if (match.kind === "exact") {
        const currentFsIdentity = this.env.fsIdentityOf(match.rootPath);
        if (
          currentFsIdentity &&
          (existing.fsIdentity === null ||
            existing.fsIdentity.device !== currentFsIdentity.device ||
            existing.fsIdentity.inode !== currentFsIdentity.inode)
        ) {
          nextIdentity = { ...nextIdentity, fsIdentity: currentFsIdentity };
          audit.push({
            event: "fs-identity-refresh",
            workspaceId: match.workspaceId,
            canonicalPath: match.rootPath,
          });
        }
      }
      this.saveLocked(
        { ...doc, workspaces: { ...doc.workspaces, [match.workspaceId]: nextIdentity } },
        doc.revision,
        audit,
      );
      return {
        kind: "workspace",
        workspaceId: match.workspaceId,
        rootPath: match.rootPath,
        matchedBy: match.kind,
        isNew: false,
        needsRebindConfirmation: false,
        rebindProposal: null,
      } satisfies ResolvedWorkspace;
    });
  }

  /**
   * 两步投影协议第一步（委托 identity-projection；持 workspace 锁）。
   * 返回后调用 projectIdentity 执行第二步；两步之间崩溃由 repairProjections 收敛。
   */
  writeIdentity(workspaceId: WorkspaceId, change: IdentityChange): { meta: WorkspaceMeta; publicFieldsChanged: boolean } {
    return writeWorkspaceIdentity(this.layout, workspaceId, change, {
      acquireLock: (key) => this.acquireLock(key),
      isCurrentOwner: (key, token) => this.locks.isCurrentOwner(key, token),
      epochMs: this.clock(),
    });
  }

  /**
   * 两步投影协议第二步：持 Registry 锁把 workspace.json 公开字段投影到
   * Registry，sourceRevision＝当前 identityRevision。幂等：已一致则零写入。
   */
  projectIdentity(workspaceId: WorkspaceId): RegistryDocument {
    return this.update((doc) => {
      const entry = doc.workspaces[workspaceId];
      if (!entry) return null;
      const meta = readWorkspaceMeta(this.layout, workspaceId);
      if (!meta) return null;
      if (this.projectionInSync(entry, meta)) return null;
      return {
        doc: this.replayProjection(doc, workspaceId, entry, meta),
        audit: [
          {
            event: "registry-projection",
            workspaceId,
            sourceRevision: meta.identityRevision,
          },
        ],
      };
    });
  }

  /** 两步协议一次完成（正常路径；崩溃点测试单独驱动两步）。 */
  updateIdentity(workspaceId: WorkspaceId, change: IdentityChange): { meta: WorkspaceMeta } {
    const { meta } = this.writeIdentity(workspaceId, change);
    this.projectIdentity(workspaceId);
    return { meta };
  }

  private projectionInSync(entry: WorkspaceIdentity, meta: WorkspaceMeta): boolean {
    return (
      entry.sourceRevision === meta.identityRevision &&
      entry.agentName === meta.agentName &&
      entry.displayName === meta.displayName &&
      entry.publicRole === meta.publicRole &&
      entry.state === meta.state
    );
  }

  private replayProjection(
    doc: RegistryDocument,
    workspaceId: string,
    entry: WorkspaceIdentity,
    meta: WorkspaceMeta,
  ): RegistryDocument {
    const next: WorkspaceIdentity = {
      ...entry,
      agentName: meta.agentName,
      displayName: meta.displayName,
      publicRole: meta.publicRole,
      state: meta.state,
      sourceRevision: meta.identityRevision,
    };
    return { ...doc, workspaces: { ...doc.workspaces, [workspaceId]: next } };
  }

  /**
   * §9.4 第 4 条 projection-repair（加载／doctor 入口）：
   * 逐条校验 sourceRevision 对 identityRevision（及公开字段字节一致），
   * 失配以 workspace 为权威重放投影并写 projection-repair 审计。
   * 幂等：重复检测同一失配只产生一次有效重放（修复后即一致，二跑零写入）。
   * 同时保证 public-agents.json 存在且与当前 Registry revision 一致
   *（损坏／缺失直接重建，§6.3）。
   */
  repairProjections(): { repaired: WorkspaceId[] } {
    const repaired: WorkspaceId[] = [];
    this.withRegistryLock(() => {
      const doc = this.load();
      let next = doc;
      const audit: AuditEvent[] = [];
      for (const [rawId, entry] of Object.entries(doc.workspaces)) {
        const workspaceId = asWorkspaceId(rawId);
        if (!workspaceId) continue;
        const meta = readWorkspaceMeta(this.layout, workspaceId);
        // workspace.json 缺失／损坏时无权威可重放，留给 doctor 报告。
        if (!meta) continue;
        if (this.projectionInSync(entry, meta)) continue;
        next = this.replayProjection(next, workspaceId, next.workspaces[workspaceId]!, meta);
        repaired.push(workspaceId);
        audit.push({
          event: "projection-repair",
          workspaceId,
          fromSourceRevision: entry.sourceRevision,
          toSourceRevision: meta.identityRevision,
        });
      }
      if (repaired.length > 0) {
        this.saveLocked(next, doc.revision, audit);
        return;
      }
      // 无失配：仅确保投影文件本身健在（不 bump revision，投影是派生数据）。
      const projection = this.loadPublicAgents();
      if (!projection || projection.registryRevision !== doc.revision) {
        this.rebuildPublicProjectionLocked(doc);
      }
    });
    return { repaired };
  }

  /**
   * `/memory-rebind` confirm 段（dry-run 见 core/services/resolver-rebind.ts）：
   * 锁内以 plan 的 baseRegistryRevision 做 CAS 复核后应用，写 rebind 审计。
   * 调用方必须已取得用户确认（fail-closed 契约由命令层执法）。
   */
  applyRebind(plan: RebindPlan): RebindApplyResult {
    return this.withRegistryLock(() => {
      const doc = this.load();
      const result = applyRebindToDocument(doc, plan, {
        fsIdentity: this.env.fsIdentityOf(plan.toPath),
        lastSeenAt: nowSingaporeIso(this.clock()),
      });
      if (!result.ok) return result;
      const saved = this.saveLocked(result.document, doc.revision, [
        {
          event: "rebind",
          workspaceId: plan.workspaceId,
          fromPath: plan.fromPath,
          toPath: plan.toPath,
        },
      ]);
      return { ok: true, document: saved };
    });
  }
}
