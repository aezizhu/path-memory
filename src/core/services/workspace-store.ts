/**
 * Workspace Store（02-架构方案 §6.5，03-完整开发计划 Phase 4 工作项 2、
 * Phase 5 工作项 5／8／9／14）。
 *
 * 每个 workspace 只保存相对 Master 的增量：IDENTITY／MEMORY／DECISIONS、
 * daily/、proposals/、handoff-artifacts/；元数据在 workspace.json
 *（revision、identityRevision、hash、mtime、公开投影字段——由 S3
 * identity-projection 管辖）。本 store 管辖内容文件：
 *
 * - 写入走 §9.2 八步原子写协议＋CAS（base revision 失配即拒绝，§8.2）；
 * - IDENTITY.md 与公开投影字段的写入必须走 S3 的 writeWorkspaceIdentity
 *  （两步投影协议），本 store 的 write 仅接受 MEMORY.md／DECISIONS.md；
 * - daily 按需检索、不全量注入（§6.6／§6.7），写入不 bump 内容 revision
 *  （非 manifest 受管文件，hash 不入 workspace.json）；
 * - 崩溃恢复（§9.4 第 1 条）：hash 失配而内容自校验通过时就地重建
 *   workspace.json hash、分配新 revision（identityRevision 就地保留）、
 *   写 recovery 审计；内容不可读 → degraded，不折叠为空记忆（§6.6）；
 * - 外部编辑检测（§9.4 第 2 条／FR-31）：每次加载与每次 CAS 写前比对
 *   mtime＋hash 与 workspace.json 记录；记录的 mtime 存在且失配即判
 *   out-of-band 编辑——bump revision、写 external-edit 审计、进行中的
 *   CAS 写失败重试；被编辑文件为 IDENTITY.md 时从正文重算公开投影字段，
 *   实际变更即递增 identityRevision（Registry 投影重放由调用方经
 *   repairProjections 触发，产生 projection-repair 第二笔审计）；
 * - 备份（§9.3）：覆盖／删除类写入在同一锁持有期内先落 backups/ 记录。
 */
import fs from "node:fs";
import path from "node:path";
import { AtomicLockCoordinator } from "../../storage/locks/atomic-lock-coordinator.js";
import type { AtomicLockLease } from "../../storage/locks/atomic-lock-coordinator.js";
import { acquireLockWithWait } from "../../storage/markdown/lock-wait.js";
import { memoryLayout, isValidDailyDate } from "../../storage/markdown/memory-layout.js";
import type { MemoryLayout } from "../../storage/markdown/memory-layout.js";
import { readManagedFile } from "../../storage/markdown/managed-file.js";
import {
  appendAuditLineSync,
  atomicWriteFileSync,
  nowSingaporeIso,
  sha256Hex,
} from "../../storage/registry/atomic-file.js";
import type { Durability } from "../../storage/registry/atomic-file.js";
import { registryLayout, workspaceLockKey } from "../../storage/registry/registry-paths.js";
import type { RegistryLayout } from "../../storage/registry/registry-paths.js";
import { ensureWorkspaceMeta, readWorkspaceMeta } from "../../storage/registry/identity-projection.js";
import type { PublicIdentityFields } from "../../storage/registry/identity-projection.js";
import { parseIdentityMarkdownFields } from "../../storage/registry/identity-markdown.js";
import { BackupStore } from "../../storage/backups.js";
import type { BackupKind } from "../../storage/backups.js";
import type { QuarantineStore } from "../../storage/quarantine.js";
import { WORKSPACE_FILES } from "../domain/workspace-memory.js";
import type {
  DailyEntryRef,
  WorkspaceFileName,
  WorkspaceMemory,
  WorkspaceMeta,
} from "../domain/workspace-memory.js";
import type { ManagedFileSnapshot } from "../domain/master-memory.js";
import { asWorkspaceId } from "../domain/ids.js";
import type { Revision, WorkspaceId } from "../domain/ids.js";
import type { BackendWriteResult } from "../ports/memory-backend-port.js";
import type { SearchableDocument } from "../domain/memory-types.js";

const EMPTY_HASH = sha256Hex("");

/** 长期内容写入仅限这两个文件；IDENTITY.md 走两步投影协议（§6.3）。 */
export type WorkspaceWritableFile = "MEMORY.md" | "DECISIONS.md";

export type WorkspaceLoadResult =
  | {
      readonly ok: true;
      readonly value: WorkspaceMemory;
      /** true＝本次加载触发了 §9.4 第 1 条 hash 重建（或第 2 条外部编辑吸收）。 */
      readonly recovered: boolean;
      /** true＝本次加载检测到 out-of-band 手工编辑（§9.4 第 2 条）。 */
      readonly externalEdit: boolean;
      /**
       * true＝IDENTITY.md 手工编辑改动了公开投影字段，identityRevision
       * 已递增——调用方必须随后执行 RegistryStore.repairProjections()
       * 完成投影重放（第二笔 projection-repair 审计）。
       */
      readonly identityFieldsChanged: boolean;
    }
  | { readonly ok: false; readonly degraded: true; readonly error: string };

/** 写结果：BackendWriteResult ＋ 同锁期备份 id（未要求备份为 null）。 */
export interface StoreWriteResult extends BackendWriteResult {
  readonly backupId: string | null;
}

export interface WorkspaceWriteRequest {
  readonly workspaceId: WorkspaceId;
  readonly fileName: WorkspaceWritableFile;
  readonly content: string;
  /** CAS 基准：与当前 workspace.json revision 不匹配时写入必须失败。 */
  readonly baseRevision: Revision;
  /** 审计用写入原因（政策层强制携带，§6.8）。 */
  readonly reason: string;
  /** 覆盖／删除类写入的同锁期备份要求（§9.3；政策层决定）。 */
  readonly backup?: { readonly kind: BackupKind; readonly reason: string };
}

export interface WorkspaceStoreOptions {
  readonly lockCoordinator?: AtomicLockCoordinator;
  readonly lockWaitMs?: number;
  readonly lockStaleMs?: number;
  readonly clock?: () => number;
}

function failResult(revision: Revision, error: string): StoreWriteResult {
  return {
    ok: false,
    revision,
    readBackVerified: false,
    durability: "full",
    error,
    backupId: null,
  };
}

export class WorkspaceStore {
  readonly layout: MemoryLayout;
  readonly registry: RegistryLayout;
  readonly backups: BackupStore;
  private readonly locks: AtomicLockCoordinator;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;
  private readonly clock: () => number;

  constructor(storageRoot: string, options: WorkspaceStoreOptions = {}) {
    this.layout = memoryLayout(storageRoot);
    this.registry = registryLayout(storageRoot);
    this.locks = options.lockCoordinator ?? AtomicLockCoordinator.shared(this.registry.locksDbPath);
    this.lockWaitMs = options.lockWaitMs ?? 10_000;
    this.lockStaleMs = options.lockStaleMs ?? 30_000;
    this.clock = options.clock ?? Date.now;
    this.backups = new BackupStore(storageRoot, { clock: this.clock });
  }

  private withWorkspaceLock<T>(workspaceId: WorkspaceId, fn: (lease: AtomicLockLease) => T): T {
    const lease = acquireLockWithWait(
      this.locks,
      workspaceLockKey(workspaceId),
      this.lockWaitMs,
      this.lockStaleMs,
    );
    try {
      return fn(lease);
    } finally {
      lease.release();
    }
  }

  private writeMetaLocked(meta: WorkspaceMeta): Durability {
    const result = atomicWriteFileSync(
      this.registry.workspaceMetaPath(meta.workspaceId),
      `${JSON.stringify(meta, null, 2)}\n`,
    );
    return result.durability;
  }

  /**
   * 初始化（幂等）：确保 workspace.json 骨架（委托 S3 ensureWorkspaceMeta）、
   * 三个内容文件（缺失者建空文件）与 daily/、proposals/、handoff-artifacts/
   * 目录（0700，§6.5／§11.1）。
   */
  ensureWorkspace(workspaceId: WorkspaceId, fields: PublicIdentityFields): WorkspaceMeta {
    if (!asWorkspaceId(workspaceId)) {
      throw new Error(`invalid workspace id (must be UUID): ${workspaceId}`);
    }
    return this.withWorkspaceLock(workspaceId, () => {
      const epochMs = this.clock();
      const meta = ensureWorkspaceMeta(this.registry, workspaceId, fields, epochMs);
      for (const dir of [
        this.layout.workspaceDailyDir(workspaceId),
        this.layout.workspaceProposalsDir(workspaceId),
        this.layout.workspaceHandoffArtifactsDir(workspaceId),
      ]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      for (const name of WORKSPACE_FILES) {
        const filePath = this.layout.workspaceFilePath(workspaceId, name);
        if (!fs.existsSync(filePath)) atomicWriteFileSync(filePath, "");
      }
      return meta;
    });
  }

  private listDailyRefs(workspaceId: WorkspaceId): DailyEntryRef[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.layout.workspaceDailyDir(workspaceId));
    } catch {
      return [];
    }
    return names
      .filter((n) => n.endsWith(".md") && isValidDailyDate(n.slice(0, -3)))
      .sort()
      .map((n) => ({ date: n.slice(0, -3), relativePath: `daily/${n}` }));
  }

  private listProposalIds(workspaceId: WorkspaceId): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.layout.workspaceProposalsDir(workspaceId));
    } catch {
      return [];
    }
    return names
      .filter((n) => n.endsWith(".json"))
      .map((n) => n.slice(0, -5))
      .sort();
  }

  /** 记录的 mtime 存在且与磁盘失配＝out-of-band 编辑（§9.4 第 2 条）。 */
  private isExternalEdit(
    meta: WorkspaceMeta,
    name: WorkspaceFileName,
    snapshot: ManagedFileSnapshot,
  ): boolean {
    const recorded = meta.mtimes?.[name];
    return recorded !== undefined && recorded !== snapshot.mtimeMs;
  }

  /**
   * 快照加载。文件缺失且记录 hash 为空串 hash → 视为空内容（注册后未
   * ensureWorkspace 的合法状态）；hash 失配而内容可读 → §9.4 第 1／2 条
   * 恢复（外部编辑吸收＋识别）；内容丢失（缺失但记录非空）或不可读
   * → degraded（read-only recovery：修复走 repairCorruption）。
   */
  load(workspaceId: WorkspaceId): WorkspaceLoadResult {
    if (!asWorkspaceId(workspaceId)) {
      return { ok: false, degraded: true, error: `invalid workspace id (must be UUID): ${workspaceId}` };
    }
    const meta = readWorkspaceMeta(this.registry, workspaceId);
    if (!meta) {
      return {
        ok: false,
        degraded: true,
        error: `workspace.json missing or corrupt for ${workspaceId}`,
      };
    }

    const snapshots = new Map<WorkspaceFileName, ManagedFileSnapshot>();
    let mismatch = false;
    for (const name of WORKSPACE_FILES) {
      const read = readManagedFile(this.layout.workspaceFilePath(workspaceId, name), name);
      if (read.kind === "ok") {
        snapshots.set(name, read.snapshot);
        if (read.snapshot.hash !== meta.hashes[name]) mismatch = true;
        continue;
      }
      if (read.kind === "missing" && meta.hashes[name] === EMPTY_HASH) {
        snapshots.set(name, { fileName: name, content: "", hash: EMPTY_HASH, mtimeMs: 0 });
        continue;
      }
      const detail = read.kind === "missing" ? "file missing but recorded hash is non-empty" : read.error;
      return {
        ok: false,
        degraded: true,
        error: `workspace file unreadable: ${name}: ${detail}`,
      };
    }

    let effectiveMeta = meta;
    let recovered = false;
    let externalEdit = false;
    let identityFieldsChanged = false;
    if (mismatch) {
      effectiveMeta = this.withWorkspaceLock(workspaceId, () => {
        const current = readWorkspaceMeta(this.registry, workspaceId);
        if (!current) throw new Error(`workspace.json disappeared during recovery: ${workspaceId}`);
        const hashes = { ...current.hashes };
        const mtimes = { ...(current.mtimes ?? {}) };
        const externalEditFiles: WorkspaceFileName[] = [];
        const recoveryFiles: WorkspaceFileName[] = [];
        for (const name of WORKSPACE_FILES) {
          // 锁内重读，避免与并发写者竞争产生过期 hash。
          const read = readManagedFile(this.layout.workspaceFilePath(workspaceId, name), name);
          if (read.kind !== "ok") continue;
          snapshots.set(name, read.snapshot);
          if (read.snapshot.hash === current.hashes[name]) continue;
          (this.isExternalEdit(current, name, read.snapshot) ? externalEditFiles : recoveryFiles).push(name);
          hashes[name] = read.snapshot.hash;
          mtimes[name] = read.snapshot.mtimeMs;
        }
        if (externalEditFiles.length === 0 && recoveryFiles.length === 0) return current;

        // IDENTITY.md 被改动：workspace 层为公开身份权威——从正文重算
        // 公开投影字段；实际变更即递增 identityRevision（§9.4 第 2 条）。
        let nextFields = {
          agentName: current.agentName,
          displayName: current.displayName,
          publicRole: current.publicRole,
        };
        const identityTouched =
          externalEditFiles.includes("IDENTITY.md") || recoveryFiles.includes("IDENTITY.md");
        if (identityTouched) {
          const parsed = parseIdentityMarkdownFields(snapshots.get("IDENTITY.md")!.content);
          nextFields = {
            agentName: parsed.agentName ?? current.agentName,
            displayName: parsed.displayName ?? current.displayName,
            publicRole: parsed.publicRole ?? current.publicRole,
          };
          identityFieldsChanged =
            nextFields.agentName !== current.agentName ||
            nextFields.displayName !== current.displayName ||
            nextFields.publicRole !== current.publicRole;
        }

        const epochMs = this.clock();
        // §9.4 第 1 条：identityRevision 就地保留；仅公开字段实际变更时递增。
        const rebuilt: WorkspaceMeta = {
          ...current,
          ...nextFields,
          revision: current.revision + 1,
          identityRevision: current.identityRevision + (identityFieldsChanged ? 1 : 0),
          hashes,
          mtimes,
          updatedAt: nowSingaporeIso(epochMs),
        };
        this.writeMetaLocked(rebuilt);
        if (externalEditFiles.length > 0) {
          appendAuditLineSync(
            this.registry.auditDir,
            {
              event: "external-edit",
              workspaceId,
              files: externalEditFiles,
              revision: rebuilt.revision,
              identityRevision: rebuilt.identityRevision,
              identityFieldsChanged,
            },
            epochMs,
          );
          externalEdit = true;
        }
        if (recoveryFiles.length > 0) {
          appendAuditLineSync(
            this.registry.auditDir,
            {
              event: "workspace-recovery",
              workspaceId,
              revision: rebuilt.revision,
              reason: "hash-mismatch",
            },
            epochMs,
          );
        }
        recovered = true;
        return rebuilt;
      });
    }

    return {
      ok: true,
      recovered,
      externalEdit,
      identityFieldsChanged,
      value: {
        workspaceId,
        meta: effectiveMeta,
        identity: snapshots.get("IDENTITY.md")!,
        memory: snapshots.get("MEMORY.md")!,
        decisions: snapshots.get("DECISIONS.md")!,
        daily: this.listDailyRefs(workspaceId),
        proposalIds: this.listProposalIds(workspaceId),
      },
    };
  }

  /**
   * 长期内容 CAS 写入（MEMORY.md／DECISIONS.md；§9.2 全 8 步）。
   * - 写前外部编辑检测（§9.4 第 2 条）：目标文件磁盘 hash／mtime 与
   *   workspace.json 记录失配 → 本次 CAS 失败，吸收手工编辑（bump
   *   revision＋external-edit 审计），返回新 revision 供重试——绝不覆盖
   *   人为改动；
   * - baseRevision ≠ 当前 revision → 拒绝并返回当前 revision 供重试；
   * - 要求备份时在同一锁持有期内先落 backups/（§9.3）；
   * - 成功后 revision＋1（identityRevision 不变——内容写入不触发投影，
   *   §6.3），workspace.json 与审计在同一锁持有期内更新。
   */
  write(request: WorkspaceWriteRequest): StoreWriteResult {
    if (!asWorkspaceId(request.workspaceId)) {
      return failResult(0, `invalid workspace id (must be UUID): ${request.workspaceId}`);
    }
    return this.withWorkspaceLock(request.workspaceId, (lease) => {
      const meta = readWorkspaceMeta(this.registry, request.workspaceId);
      if (!meta) {
        return failResult(
          0,
          `workspace.json missing for ${request.workspaceId}; register the workspace first`,
        );
      }

      // §9.4 第 2 条：CAS 写前比对目标文件 mtime＋hash 与 manifest 记录。
      const filePath = this.layout.workspaceFilePath(request.workspaceId, request.fileName);
      const onDisk = readManagedFile(filePath, request.fileName);
      const epochMs = this.clock();
      if (onDisk.kind === "ok" && onDisk.snapshot.hash !== meta.hashes[request.fileName]) {
        const external = this.isExternalEdit(meta, request.fileName, onDisk.snapshot);
        const absorbed: WorkspaceMeta = {
          ...meta,
          revision: meta.revision + 1,
          hashes: { ...meta.hashes, [request.fileName]: onDisk.snapshot.hash },
          mtimes: { ...(meta.mtimes ?? {}), [request.fileName]: onDisk.snapshot.mtimeMs },
          updatedAt: nowSingaporeIso(epochMs),
        };
        this.writeMetaLocked(absorbed);
        appendAuditLineSync(
          this.registry.auditDir,
          {
            event: external ? "external-edit" : "workspace-recovery",
            workspaceId: request.workspaceId,
            files: [request.fileName],
            revision: absorbed.revision,
            reason: "cas-write-precheck",
          },
          epochMs,
        );
        return failResult(
          absorbed.revision,
          `external edit detected on ${request.fileName}: on-disk content differs from manifest; ` +
            `edit absorbed as revision ${absorbed.revision} — re-read and retry (§9.4 rule 2)`,
        );
      }

      if (meta.revision !== request.baseRevision) {
        return failResult(
          meta.revision,
          `revision CAS conflict: expected base ${request.baseRevision}, on-disk ${meta.revision}`,
        );
      }

      // §9.3：备份与内容修改在同一锁持有期内完成。
      let backupId: string | null = null;
      if (request.backup) {
        const currentContent = onDisk.kind === "ok" ? onDisk.snapshot.content : "";
        const record = this.backups.create({
          layer: "workspace",
          workspaceId: request.workspaceId,
          fileName: request.fileName,
          content: currentContent,
          revision: meta.revision,
          identityRevision: meta.identityRevision,
          kind: request.backup.kind,
          reason: request.backup.reason,
        });
        backupId = record.backupId;
      }

      // §9.1 fence（atomic-lock-coordinator.isCurrentOwner）：staleMs 过期的
      // 持锁者会被合法夺锁（tryAcquire），若它恰在此写事务中途被挂起
      // （SIGSTOP／重度换页／慢 NFS）而 peer 已夺锁并提交了新 revision，
      // 上面基于 early-read 的 CAS 会以过期快照通过、就地覆盖 peer 的已提交
      // 写。故在原子发布前重读磁盘 meta＋校验仍持锁（对齐
      // RegistryStore.saveLocked 的 fresh-read CAS），失配即放弃并返回当前
      // revision 供重试——绝不在被夺的租约上覆盖他人已提交的记忆。
      const fenced = readWorkspaceMeta(this.registry, request.workspaceId);
      if (
        !this.locks.isCurrentOwner(workspaceLockKey(request.workspaceId), lease.token) ||
        !fenced ||
        fenced.revision !== meta.revision
      ) {
        return failResult(
          fenced?.revision ?? meta.revision,
          `lock lease taken over during write (holder suspended past stale window); ` +
            `on-disk revision ${fenced?.revision ?? "unknown"} — re-read and retry (§9.1)`,
        );
      }

      const fileWrite = atomicWriteFileSync(filePath, request.content);
      const writtenMtime = fs.statSync(filePath).mtimeMs;
      const next: WorkspaceMeta = {
        ...meta,
        revision: meta.revision + 1,
        hashes: { ...meta.hashes, [request.fileName]: fileWrite.sha256 },
        mtimes: { ...(meta.mtimes ?? {}), [request.fileName]: writtenMtime },
        updatedAt: nowSingaporeIso(epochMs),
      };
      const metaDurability = this.writeMetaLocked(next);
      const durability: Durability =
        fileWrite.durability === "reduced" || metaDurability === "reduced" ? "reduced" : "full";
      appendAuditLineSync(
        this.registry.auditDir,
        {
          event: "workspace-write",
          workspaceId: request.workspaceId,
          file: request.fileName,
          revision: next.revision,
          hash: fileWrite.sha256,
          reason: request.reason,
          ...(backupId !== null ? { backupId } : {}),
        },
        epochMs,
      );
      return {
        ok: true,
        revision: next.revision,
        readBackVerified: true, // atomicWriteFileSync 回读 hash 校验失败会抛错
        durability,
        error: null,
        backupId,
      };
    });
  }

  /**
   * §9.4 第 1 条（quarantine 分支）：workspace.json 自身损坏时的重建。
   * - 可解析 → 幂等返回（不触碰）；
   * - 存在但不可解析 → 隔离到 quarantine/，从内容文件重建 hashes/mtimes；
   * - identityRevision 禁止归零：取 max(最新备份记录值, Registry
   *   sourceRevision)＋1——确保重建后必然触发一次投影校验（repair）
   *   而非静默判为一致；
   * - 公开字段以 IDENTITY.md 正文（workspace 层权威）优先，其次
   *   fallbackFields（Registry 投影），最后占位。
   */
  recoverCorruptMeta(
    workspaceId: WorkspaceId,
    options: {
      readonly quarantine: QuarantineStore;
      readonly registrySourceRevision: number | null;
      readonly fallbackFields: PublicIdentityFields | null;
    },
  ): WorkspaceMeta | null {
    if (!asWorkspaceId(workspaceId)) return null;
    return this.withWorkspaceLock(workspaceId, () => {
      const existing = readWorkspaceMeta(this.registry, workspaceId);
      if (existing) return existing; // 幂等：可解析即不重建

      const metaPath = this.registry.workspaceMetaPath(workspaceId);
      options.quarantine.quarantineFile(metaPath, "workspace.json corrupt");

      const hashes = {} as Record<WorkspaceFileName, string>;
      const mtimes: Partial<Record<WorkspaceFileName, number>> = {};
      let identityContent = "";
      for (const name of WORKSPACE_FILES) {
        const read = readManagedFile(this.layout.workspaceFilePath(workspaceId, name), name);
        if (read.kind === "ok") {
          hashes[name] = read.snapshot.hash;
          mtimes[name] = read.snapshot.mtimeMs;
          if (name === "IDENTITY.md") identityContent = read.snapshot.content;
        } else {
          hashes[name] = EMPTY_HASH;
        }
      }

      const backupRecords = this.backups.list({ layer: "workspace", workspaceId });
      const latest = backupRecords[0] ?? null;
      const backupIdentityRevision = latest?.identityRevision ?? 0;
      const backupRevision = latest?.revision ?? 0;
      const identityRevision =
        Math.max(backupIdentityRevision, options.registrySourceRevision ?? 0) + 1;

      const parsed = parseIdentityMarkdownFields(identityContent);
      const fallback = options.fallbackFields;
      const epochMs = this.clock();
      const now = nowSingaporeIso(epochMs);
      const rebuilt: WorkspaceMeta = {
        schemaVersion: 1,
        workspaceId,
        revision: backupRevision + 1,
        identityRevision,
        hashes,
        mtimes,
        agentName: parsed.agentName ?? fallback?.agentName ?? workspaceId,
        displayName: parsed.displayName ?? fallback?.displayName ?? workspaceId,
        publicRole: parsed.publicRole ?? fallback?.publicRole ?? "",
        state: fallback?.state ?? "active",
        createdAt: now,
        updatedAt: now,
      };
      this.writeMetaLocked(rebuilt);
      appendAuditLineSync(
        this.registry.auditDir,
        {
          event: "workspace-recovery",
          workspaceId,
          reason: "meta-corrupt-rebuilt",
          revision: rebuilt.revision,
          identityRevision: rebuilt.identityRevision,
        },
        epochMs,
      );
      return rebuilt;
    });
  }

  /**
   * §9.4 第 1 条（quarantine 分支）：内容文件截断／损坏时——隔离到
   * quarantine/ 并从 backups/ 回退（恢复＝携带 base revision 的写入，
   * §9.3）。无备份可回退时不伪造内容：保持 degraded（read-only
   * recovery），由人工处置。
   */
  repairContentFile(
    workspaceId: WorkspaceId,
    fileName: WorkspaceWritableFile | "IDENTITY.md",
    quarantine: QuarantineStore,
  ): { readonly restored: boolean; readonly backupId: string | null; readonly error: string | null } {
    if (!asWorkspaceId(workspaceId)) {
      return { restored: false, backupId: null, error: `invalid workspace id: ${workspaceId}` };
    }
    return this.withWorkspaceLock(workspaceId, () => {
      const meta = readWorkspaceMeta(this.registry, workspaceId);
      if (!meta) {
        return { restored: false, backupId: null, error: "workspace.json missing; run recoverCorruptMeta first" };
      }
      const filePath = this.layout.workspaceFilePath(workspaceId, fileName);
      const read = readManagedFile(filePath, fileName);
      const corrupt =
        read.kind === "error" || (read.kind === "missing" && meta.hashes[fileName] !== EMPTY_HASH);
      if (!corrupt) {
        return { restored: false, backupId: null, error: null }; // 无需修复（幂等）
      }
      quarantine.quarantineFile(filePath, `content file corrupt: ${fileName}`);

      const backup = this.backups.list({ layer: "workspace", workspaceId, fileName })[0] ?? null;
      if (!backup) {
        return {
          restored: false,
          backupId: null,
          error: `no backup available for ${fileName}; store stays read-only (degraded)`,
        };
      }
      const epochMs = this.clock();
      const fileWrite = atomicWriteFileSync(filePath, backup.content);
      const writtenMtime = fs.statSync(filePath).mtimeMs;
      const next: WorkspaceMeta = {
        ...meta,
        revision: meta.revision + 1,
        hashes: { ...meta.hashes, [fileName]: fileWrite.sha256 },
        mtimes: { ...(meta.mtimes ?? {}), [fileName]: writtenMtime },
        updatedAt: nowSingaporeIso(epochMs),
      };
      this.writeMetaLocked(next);
      appendAuditLineSync(
        this.registry.auditDir,
        {
          event: "recovery-restore",
          workspaceId,
          file: fileName,
          backupId: backup.backupId,
          revision: next.revision,
          hash: fileWrite.sha256,
        },
        epochMs,
      );
      return { restored: true, backupId: backup.backupId, error: null };
    });
  }

  /**
   * daily 写入（模型可自主写入层，政策＋scanner 门禁由 Governance 执法）。
   * 整文件原子替换；不 bump 内容 revision，审计单独记录。
   */
  writeDaily(workspaceId: WorkspaceId, date: string, content: string): BackendWriteResult {
    if (!asWorkspaceId(workspaceId)) {
      return {
        ok: false,
        revision: 0,
        readBackVerified: false,
        durability: "full",
        error: `invalid workspace id (must be UUID): ${workspaceId}`,
      };
    }
    if (!isValidDailyDate(date)) {
      return {
        ok: false,
        revision: 0,
        readBackVerified: false,
        durability: "full",
        error: `invalid daily date: ${date}（expected YYYY-MM-DD）`,
      };
    }
    return this.withWorkspaceLock(workspaceId, () => {
      const meta = readWorkspaceMeta(this.registry, workspaceId);
      if (!meta) {
        return {
          ok: false,
          revision: 0,
          readBackVerified: false,
          durability: "full" as const,
          error: `workspace.json missing for ${workspaceId}; register the workspace first`,
        };
      }
      fs.mkdirSync(this.layout.workspaceDailyDir(workspaceId), { recursive: true, mode: 0o700 });
      const epochMs = this.clock();
      const result = atomicWriteFileSync(this.layout.workspaceDailyPath(workspaceId, date), content);
      appendAuditLineSync(
        this.registry.auditDir,
        { event: "workspace-daily-write", workspaceId, date, hash: result.sha256 },
        epochMs,
      );
      return {
        ok: true,
        revision: meta.revision,
        readBackVerified: true,
        durability: result.durability,
        error: null,
      };
    });
  }

  readDaily(workspaceId: WorkspaceId, date: string): string | null {
    if (!asWorkspaceId(workspaceId) || !isValidDailyDate(date)) return null;
    try {
      return fs.readFileSync(this.layout.workspaceDailyPath(workspaceId, date), "utf-8");
    } catch {
      return null;
    }
  }

  /**
   * 检索输入文档（§6.7 第 3 步：workspace memory、decisions 和近期 daily）。
   * daily 为模型生成未确认层 → untrusted，注入时须 fence（§6.6）。
   * 文件路径为相对存储根的可读路径（检索结果标注用）。
   */
  buildSearchDocuments(
    workspaceId: WorkspaceId,
    options: { readonly recentDailyLimit?: number } = {},
  ): SearchableDocument[] {
    const load = this.load(workspaceId);
    if (!load.ok) return [];
    const prefix = path.join("workspaces", workspaceId);
    const docs: SearchableDocument[] = [
      {
        layer: "workspace",
        file: path.join(prefix, "MEMORY.md"),
        date: null,
        untrusted: false,
        content: load.value.memory.content,
      },
      {
        layer: "workspace",
        file: path.join(prefix, "DECISIONS.md"),
        date: null,
        untrusted: false,
        content: load.value.decisions.content,
      },
    ];
    const limit = options.recentDailyLimit ?? 7;
    const recent = load.value.daily.slice(-limit);
    for (const ref of recent) {
      const content = this.readDaily(workspaceId, ref.date);
      if (content === null) continue;
      docs.push({
        layer: "workspace",
        file: path.join(prefix, ref.relativePath),
        date: ref.date,
        untrusted: true,
        content,
      });
    }
    return docs;
  }
}
