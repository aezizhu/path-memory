/**
 * Handoff Store（02-架构方案 §10.2／§10.5／§10.6，03-完整开发计划
 * Phase 7 工作项 2／8／12／13）。
 *
 * - `status` 字段是状态的唯一权威；pending/／running/／terminal/ 目录仅为
 *   派生索引（§10.2），`sweep()` 启动扫描修正不一致；
 * - 状态转换协议：持锁（`handoff:<id>`）→ 写 status → atomic rename 移动
 *   文件 → 释放；非法转换按 §10.6 拒绝；
 * - 创建走全局 `handoffs` 锁：idempotencyKey 时间窗去重＋并发安全；
 * - 孤儿回收（lease 过期且 owner 不存活 → failed(orphaned)）、
 *   pending TTL（→ cancelled(expired)）、terminal 保留期归档（§11.5，
 *   连带目标 workspace 的 handoff-artifacts 附件一并清理）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AtomicLockCoordinator } from "../storage/locks/atomic-lock-coordinator.js";
import type { AtomicLockLease } from "../storage/locks/atomic-lock-coordinator.js";
import {
  appendAuditLineSync,
  atomicWriteFileSync,
  nowSingaporeIso,
} from "../storage/registry/atomic-file.js";
import { registryLayout } from "../storage/registry/registry-paths.js";
import { memoryLayout } from "../storage/markdown/memory-layout.js";
import {
  HANDOFF_SCHEMA_VERSION,
  isHandoffTerminal,
  isLegalHandoffTransition,
} from "../core/domain/handoff.js";
import type {
  HandoffEnvelope,
  HandoffExecutor,
  HandoffResult,
  HandoffStatus,
  HandoffStatusReason,
  HandoffWriteGrant,
} from "../core/domain/handoff.js";
import type { CollaborationConfig } from "./collab-config.js";
import { DEFAULT_COLLABORATION_CONFIG } from "./collab-config.js";
import { handoffLayout, handoffLockKey, HANDOFF_STATE_DIRS, HANDOFFS_LOCK_KEY, stateDirOf } from "./handoff-paths.js";
import type { HandoffLayout, HandoffStateDir } from "./handoff-paths.js";

export class HandoffTransitionError extends Error {
  constructor(
    readonly handoffId: string,
    readonly from: HandoffStatus,
    readonly to: HandoffStatus,
  ) {
    super(`illegal handoff transition ${from} → ${to} (${handoffId})（§10.6 状态机拒绝）`);
    this.name = "HandoffTransitionError";
  }
}

export class HandoffNotFoundError extends Error {
  constructor(readonly handoffId: string) {
    super(`handoff not found: ${handoffId}`);
    this.name = "HandoffNotFoundError";
  }
}

export class HandoffCorruptError extends Error {
  constructor(readonly filePath: string, cause: string) {
    super(`handoff envelope corrupt: ${filePath}: ${cause}`);
    this.name = "HandoffCorruptError";
  }
}

export class HandoffLockTimeoutError extends Error {
  constructor(readonly lockKey: string, readonly waitedMs: number) {
    super(`timed out after ${waitedMs}ms waiting for lock "${lockKey}"`);
    this.name = "HandoffLockTimeoutError";
  }
}

export interface HandoffStoreOptions {
  readonly lockCoordinator?: AtomicLockCoordinator;
  readonly lockWaitMs?: number;
  readonly lockStaleMs?: number;
  readonly clock?: () => number;
  readonly config?: CollaborationConfig;
  /** 进程存活探测（测试注入；默认 process.kill(pid, 0)）。 */
  readonly isPidAlive?: (pid: number) => boolean;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isSqliteBusy(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "SQLITE_BUSY"
  );
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM＝存在但无权限（视为存活）；ESRCH＝不存在。
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const STATUSES: readonly HandoffStatus[] = [
  "pending",
  "accepted",
  "running",
  "completed",
  "failed",
  "cancelled",
];

/** envelope 结构校验（§10.2 v1.7 字段；损坏绝不折叠为空/默认）。 */
export function validateEnvelope(raw: unknown, filePath: string): HandoffEnvelope {
  if (typeof raw !== "object" || raw === null) {
    throw new HandoffCorruptError(filePath, "top-level value is not an object");
  }
  const e = raw as Partial<HandoffEnvelope>;
  if (e.schemaVersion !== HANDOFF_SCHEMA_VERSION) {
    throw new HandoffCorruptError(filePath, `unsupported schemaVersion ${String(e.schemaVersion)}`);
  }
  if (typeof e.handoffId !== "string" || e.handoffId.length === 0) {
    throw new HandoffCorruptError(filePath, "handoffId missing");
  }
  if (typeof e.fromWorkspaceId !== "string" || typeof e.toWorkspaceId !== "string") {
    throw new HandoffCorruptError(filePath, "from/to workspace missing");
  }
  if (!STATUSES.includes(e.status as HandoffStatus)) {
    throw new HandoffCorruptError(filePath, `invalid status ${String(e.status)}`);
  }
  if (typeof e.task !== "string" || typeof e.idempotencyKey !== "string") {
    throw new HandoffCorruptError(filePath, "task/idempotencyKey missing");
  }
  if (typeof e.depth !== "number" || !Number.isInteger(e.depth) || e.depth < 0) {
    throw new HandoffCorruptError(filePath, "depth must be a non-negative integer");
  }
  return raw as HandoffEnvelope;
}

/** transition() 可附带的字段变更（仅协议允许的伴随字段）。 */
export interface HandoffTransitionPatch {
  readonly statusReason?: HandoffStatusReason | null;
  readonly executor?: HandoffExecutor | null;
  readonly result?: HandoffResult | null;
}

export interface HandoffListFilter {
  readonly status?: HandoffStatus;
  /** from 或 to 命中该 workspace 即包含（envelope 可见性由调用方另行执法）。 */
  readonly workspaceId?: string;
}

export interface SweepReport {
  readonly repairedIndex: string[];
  readonly expired: string[];
  readonly orphaned: string[];
}

export class HandoffStore {
  readonly layout: HandoffLayout;
  readonly config: CollaborationConfig;
  private readonly auditDir: string;
  private readonly locks: AtomicLockCoordinator;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;
  private readonly clock: () => number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly storageRoot: string;

  constructor(storageRoot: string, options: HandoffStoreOptions = {}) {
    this.storageRoot = path.resolve(storageRoot);
    this.layout = handoffLayout(storageRoot);
    const registry = registryLayout(storageRoot);
    this.auditDir = registry.auditDir;
    this.locks = options.lockCoordinator ?? AtomicLockCoordinator.shared(registry.locksDbPath);
    this.lockWaitMs = options.lockWaitMs ?? 10_000;
    this.lockStaleMs = options.lockStaleMs ?? 30_000;
    this.clock = options.clock ?? Date.now;
    this.config = options.config ?? DEFAULT_COLLABORATION_CONFIG;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  }

  private acquire(key: string): AtomicLockLease {
    const deadline = Date.now() + this.lockWaitMs;
    for (;;) {
      let lease: AtomicLockLease | null;
      try {
        lease = this.locks.tryAcquire(key, { staleMs: this.lockStaleMs });
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
        lease = null;
      }
      if (lease) return lease;
      if (Date.now() >= deadline) throw new HandoffLockTimeoutError(key, this.lockWaitMs);
      sleepSync(10 + Math.floor(Math.random() * 15));
    }
  }

  private withLock<T>(key: string, fn: () => T): T {
    const lease = this.acquire(key);
    try {
      return fn();
    } finally {
      lease.release();
    }
  }

  private audit(event: string, fields: Record<string, unknown>): void {
    appendAuditLineSync(this.auditDir, { event, ...fields }, this.clock());
  }

  /** envelope 定位：优先按 status 派生目录，其次全目录扫描（索引仅派生）。 */
  private locate(handoffId: string): { envelope: HandoffEnvelope; filePath: string } | null {
    for (const dir of HANDOFF_STATE_DIRS) {
      const filePath = this.layout.envelopePath(dir, handoffId);
      const loaded = this.readFile(filePath);
      if (loaded) return { envelope: loaded, filePath };
    }
    const archived = this.readFile(this.layout.archivedEnvelopePath(handoffId));
    if (archived) {
      return { envelope: archived, filePath: this.layout.archivedEnvelopePath(handoffId) };
    }
    return null;
  }

  private readFile(filePath: string): HandoffEnvelope | null {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new HandoffCorruptError(filePath, String(error));
    }
    return validateEnvelope(parsed, filePath);
  }

  private writeEnvelope(filePath: string, envelope: HandoffEnvelope): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, `${JSON.stringify(envelope, null, 2)}\n`);
  }

  read(handoffId: string): HandoffEnvelope {
    const located = this.locate(handoffId);
    if (!located) throw new HandoffNotFoundError(handoffId);
    return located.envelope;
  }

  tryRead(handoffId: string): HandoffEnvelope | null {
    return this.locate(handoffId)?.envelope ?? null;
  }

  /** 全量列举（损坏 envelope 跳过并审计，不折叠为空 store）。 */
  list(filter: HandoffListFilter = {}): HandoffEnvelope[] {
    const found: HandoffEnvelope[] = [];
    for (const dir of HANDOFF_STATE_DIRS) {
      const dirPath = this.layout.stateDir(dir);
      let names: string[];
      try {
        names = fs.readdirSync(dirPath).filter((n) => n.endsWith(".json"));
      } catch {
        continue;
      }
      for (const name of names) {
        const filePath = path.join(dirPath, name);
        let envelope: HandoffEnvelope;
        try {
          const loaded = this.readFile(filePath);
          if (!loaded) continue;
          envelope = loaded;
        } catch (error) {
          this.audit("handoff-envelope-corrupt", { filePath, error: String(error) });
          continue;
        }
        if (filter.status !== undefined && envelope.status !== filter.status) continue;
        if (
          filter.workspaceId !== undefined &&
          envelope.fromWorkspaceId !== filter.workspaceId &&
          envelope.toWorkspaceId !== filter.workspaceId
        ) {
          continue;
        }
        found.push(envelope);
      }
    }
    return found.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * 创建（§10.5 idempotencyKey 时间窗去重；全局锁内执法）。
   * 命中窗口内同 key 的非 cancelled envelope 时返回既有实例，不重复创建。
   */
  create(envelope: HandoffEnvelope): { envelope: HandoffEnvelope; deduplicated: boolean } {
    return this.withLock(HANDOFFS_LOCK_KEY, () => {
      const windowStartMs = this.clock() - this.config.idempotencyWindowMs;
      for (const existing of this.list()) {
        if (existing.idempotencyKey !== envelope.idempotencyKey) continue;
        if (existing.status === "cancelled") continue;
        const createdMs = Date.parse(existing.createdAt);
        if (Number.isFinite(createdMs) && createdMs >= windowStartMs) {
          this.audit("handoff-dedupe", {
            handoffId: existing.handoffId,
            idempotencyKey: envelope.idempotencyKey,
          });
          return { envelope: existing, deduplicated: true };
        }
      }
      const filePath = this.layout.envelopePath(stateDirOf(envelope.status), envelope.handoffId);
      this.writeEnvelope(filePath, envelope);
      this.audit("handoff-create", {
        handoffId: envelope.handoffId,
        fromWorkspaceId: envelope.fromWorkspaceId,
        toWorkspaceId: envelope.toWorkspaceId,
        depth: envelope.depth,
        parentId: envelope.parentId,
        status: envelope.status,
      });
      return { envelope, deduplicated: false };
    });
  }

  /**
   * §10.6 状态转换：持锁 → 校验合法性 → 写 status → atomic rename → 释放。
   * 触发主体的合法性（用户确认／broker 证据）由调用方（命令层／broker）执法。
   */
  transition(
    handoffId: string,
    to: HandoffStatus,
    patch: HandoffTransitionPatch = {},
  ): HandoffEnvelope {
    return this.withLock(handoffLockKey(handoffId), () => {
      const located = this.locate(handoffId);
      if (!located) throw new HandoffNotFoundError(handoffId);
      const current = located.envelope;
      if (!isLegalHandoffTransition(current.status, to)) {
        throw new HandoffTransitionError(handoffId, current.status, to);
      }
      const next: HandoffEnvelope = {
        ...current,
        status: to,
        statusReason: patch.statusReason !== undefined ? patch.statusReason : current.statusReason,
        executor: patch.executor !== undefined ? patch.executor : current.executor,
        result: patch.result !== undefined ? patch.result : current.result,
      };
      // 先在原位写入新状态（status 是唯一权威），再移动派生索引位置。
      this.writeEnvelope(located.filePath, next);
      const targetPath = this.layout.envelopePath(stateDirOf(to), handoffId);
      if (targetPath !== located.filePath) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
        fs.renameSync(located.filePath, targetPath);
      }
      // terminal 后任务文件随保留期策略处理：移入目标 workspace 私有附件目录。
      if (isHandoffTerminal(to)) this.stashTaskPrompt(next);
      this.audit("handoff-transition", {
        handoffId,
        from: current.status,
        to,
        statusReason: next.statusReason,
      });
      return next;
    });
  }

  /** writeGrant 附着（仅 pending／accepted；调用方必须已取得用户逐项确认）。 */
  attachWriteGrant(handoffId: string, grant: HandoffWriteGrant): HandoffEnvelope {
    return this.withLock(handoffLockKey(handoffId), () => {
      const located = this.locate(handoffId);
      if (!located) throw new HandoffNotFoundError(handoffId);
      const current = located.envelope;
      if (current.status !== "pending" && current.status !== "accepted") {
        throw new Error(`writeGrant 只能附着于 pending/accepted（当前 ${current.status}）`);
      }
      if (grant.handoffId !== handoffId) {
        throw new Error("writeGrant.handoffId 必须绑定目标 handoff（§10.3 一次性凭据）");
      }
      const next: HandoffEnvelope = { ...current, writeGrant: grant };
      this.writeEnvelope(located.filePath, next);
      this.audit("handoff-write-grant", { handoffId, tools: grant.tools, expiresAt: grant.expiresAt });
      return next;
    });
  }

  /** 任务文件写入（0600；目录 0700；argv 不携带正文，§10.3／§11.1）。 */
  writeTaskPrompt(handoffId: string, content: string): string {
    const dir = this.layout.taskDir(handoffId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = this.layout.taskPromptPath(handoffId);
    fs.rmSync(filePath, { force: true });
    fs.writeFileSync(filePath, content, { mode: 0o600 });
    return filePath;
  }

  /** terminal 时将 task.prompt 移入目标 workspace 私有附件目录（随保留期清理）。 */
  private stashTaskPrompt(envelope: HandoffEnvelope): void {
    const promptPath = this.layout.taskPromptPath(envelope.handoffId);
    if (!fs.existsSync(promptPath)) return;
    try {
      const artifactsDir = this.artifactsDir(envelope.toWorkspaceId, envelope.handoffId);
      fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
      const target = path.join(artifactsDir, "task.prompt");
      fs.rmSync(target, { force: true });
      fs.renameSync(promptPath, target);
      fs.rmSync(this.layout.taskDir(envelope.handoffId), { recursive: true, force: true });
    } catch (error) {
      this.audit("handoff-task-stash-failed", {
        handoffId: envelope.handoffId,
        error: String(error),
      });
    }
  }

  /** 目标 workspace 私有诊断附件目录（§5.1，目录 0700／文件 0600）。 */
  artifactsDir(toWorkspaceId: string, handoffId: string): string {
    return path.join(
      memoryLayout(this.storageRoot).workspaceHandoffArtifactsDir(toWorkspaceId),
      handoffId,
    );
  }

  /** 当前 running 数（maxParallel 锁内执法的读数面）。 */
  countRunning(): number {
    return this.list({ status: "running" }).length;
  }

  /**
   * 启动／定期扫描（§10.2 目录派生索引修正＋§10.5 TTL／孤儿回收）：
   * - envelope 所在目录与 status 不符 → 移到正确目录（status 是权威）；
   * - pending／accepted 超 TTL → cancelled(expired)；
   * - running 且 lease 过期、owner（同 host PID）不存活 → failed(orphaned)。
   */
  sweep(): SweepReport {
    const repairedIndex: string[] = [];
    const expired: string[] = [];
    const orphaned: string[] = [];
    const nowMs = this.clock();

    // 1) 派生索引修正：逐 envelope 取「自身锁」后在锁内重读并复核再 rename
    //    （与 sweepRetention 一致）。旧实现只持全局 HANDOFFS_LOCK_KEY，而
    //    transition()／renewLease() 只持 per-handoff 锁，两者不相交 → 可与
    //    transition 的「原位写新 status → rename」两步协议交错，复制出同一
    //    handoffId 的幽灵副本、把 completed 覆盖成 failed。锁内重读确保只在
    //    「目录仍与当前 status 不符且文件仍在原处」时才移动。
    for (const dir of HANDOFF_STATE_DIRS) {
      const dirPath = this.layout.stateDir(dir);
      let names: string[];
      try {
        names = fs.readdirSync(dirPath).filter((n) => n.endsWith(".json"));
      } catch {
        continue;
      }
      for (const name of names) {
        const filePath = path.join(dirPath, name);
        let scanned: HandoffEnvelope;
        try {
          const loaded = this.readFile(filePath);
          if (!loaded) continue;
          scanned = loaded;
        } catch {
          continue;
        }
        if (stateDirOf(scanned.status) === dir) continue;
        try {
          this.withLock(handoffLockKey(scanned.handoffId), () => {
            // 锁内重读原位置：transition 可能已把它移走（此处应放弃）。
            let current: HandoffEnvelope;
            try {
              const loaded = this.readFile(filePath);
              if (!loaded) return;
              current = loaded;
            } catch {
              return;
            }
            const expectedDir = stateDirOf(current.status);
            if (expectedDir === dir) return; // 锁内已一致
            if (!fs.existsSync(filePath)) return;
            const target = this.layout.envelopePath(expectedDir, current.handoffId);
            fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
            fs.renameSync(filePath, target);
            repairedIndex.push(current.handoffId);
            this.audit("handoff-index-repair", {
              handoffId: current.handoffId,
              fromDir: dir,
              toDir: expectedDir,
            });
          });
        } catch {
          // 锁等待超时等并发竞争不视为错误：下次 sweep 兜底。
        }
      }
    }

    // 2) TTL／孤儿回收（逐 envelope 持自身锁转换）。
    const ttlMs = this.config.pendingTtlHours * 3_600_000;
    for (const envelope of this.list()) {
      if (envelope.status === "pending" || envelope.status === "accepted") {
        const createdMs = Date.parse(envelope.createdAt);
        if (Number.isFinite(createdMs) && nowMs - createdMs > ttlMs) {
          try {
            this.transition(envelope.handoffId, "cancelled", { statusReason: "expired" });
            expired.push(envelope.handoffId);
          } catch {
            // 并发竞争（他进程已处理）不视为错误。
          }
        }
        continue;
      }
      if (envelope.status === "running" && envelope.executor) {
        const leaseMs = Date.parse(envelope.executor.leaseExpiresAt);
        if (!Number.isFinite(leaseMs) || leaseMs > nowMs) continue;
        // 仅同 host 能核验 owner 存活；lease 过期＋owner 不存活 → orphaned。
        if (envelope.executor.host !== os.hostname()) continue;
        if (this.isPidAlive(envelope.executor.pid)) continue;
        try {
          this.transition(envelope.handoffId, "failed", { statusReason: "orphaned" });
          orphaned.push(envelope.handoffId);
          this.audit("handoff-orphan-reclaimed", {
            handoffId: envelope.handoffId,
            pid: envelope.executor.pid,
            leaseExpiresAt: envelope.executor.leaseExpiresAt,
          });
        } catch {
          // 同上：并发竞争忽略。
        }
      }
    }
    return { repairedIndex, expired, orphaned };
  }

  /** running 中 lease 续期（broker 定期调用；§10.5 孤儿判定基准）。 */
  renewLease(handoffId: string, leaseExpiresAt: string): void {
    this.withLock(handoffLockKey(handoffId), () => {
      const located = this.locate(handoffId);
      if (!located || located.envelope.status !== "running" || !located.envelope.executor) return;
      const next: HandoffEnvelope = {
        ...located.envelope,
        executor: { ...located.envelope.executor, leaseExpiresAt },
      };
      this.writeEnvelope(located.filePath, next);
    });
  }

  /**
   * terminal 保留期归档（§11.5 默认 30 天）：envelope 移入 `handoffs/archive/`
   * 并清理目标 workspace 对应 `handoff-artifacts/<handoffId>/` 附件，写审计。
   * 期龄以 terminal 目录中 envelope 文件 mtime 为准（转换即写入时刻）。
   */
  sweepRetention(): string[] {
    const archived: string[] = [];
    const cutoffMs = this.clock() - this.config.terminalRetentionDays * 86_400_000;
    const dirPath = this.layout.stateDir("terminal");
    let names: string[];
    try {
      names = fs.readdirSync(dirPath).filter((n) => n.endsWith(".json"));
    } catch {
      return archived;
    }
    for (const name of names) {
      const filePath = path.join(dirPath, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (stat.mtimeMs > cutoffMs) continue;
      let envelope: HandoffEnvelope;
      try {
        const loaded = this.readFile(filePath);
        if (!loaded) continue;
        envelope = loaded;
      } catch {
        continue;
      }
      this.withLock(handoffLockKey(envelope.handoffId), () => {
        if (!fs.existsSync(filePath)) return;
        fs.mkdirSync(this.layout.archiveDir, { recursive: true, mode: 0o700 });
        fs.renameSync(filePath, this.layout.archivedEnvelopePath(envelope.handoffId));
        fs.rmSync(this.artifactsDir(envelope.toWorkspaceId, envelope.handoffId), {
          recursive: true,
          force: true,
        });
        archived.push(envelope.handoffId);
        this.audit("handoff-archive", {
          handoffId: envelope.handoffId,
          status: envelope.status,
          retentionDays: this.config.terminalRetentionDays,
        });
      });
    }
    return archived;
  }

  /** envelope 可见性（§6.8：仅 from／to workspace 及本机用户可读）。 */
  canReadEnvelope(envelope: HandoffEnvelope, workspaceId: string | null): boolean {
    if (workspaceId === null) return true; // 本机用户命令面
    return envelope.fromWorkspaceId === workspaceId || envelope.toWorkspaceId === workspaceId;
  }

  auditDenied(event: string, fields: Record<string, unknown>): void {
    this.audit(event, fields);
  }
}
