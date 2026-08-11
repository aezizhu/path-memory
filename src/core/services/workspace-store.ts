/**
 * Workspace Store（02-架构方案 §6.5，03-完整开发计划 Phase 4 工作项 2）。
 *
 * 每个 workspace 只保存相对 Master 的增量：IDENTITY／MEMORY／DECISIONS、
 * daily/、proposals/、handoff-artifacts/；元数据在 workspace.json
 *（revision、identityRevision、hash、公开投影字段——由 S3 identity-projection
 * 管辖）。本 store 管辖内容文件：
 *
 * - 写入走 §9.2 八步原子写协议＋CAS（base revision 失配即拒绝，§8.2）；
 * - IDENTITY.md 与公开投影字段的写入必须走 S3 的 writeWorkspaceIdentity
 *  （两步投影协议），本 store 的 write 仅接受 MEMORY.md／DECISIONS.md；
 * - daily 按需检索、不全量注入（§6.6／§6.7），写入不 bump 内容 revision
 *  （非 manifest 受管文件，hash 不入 workspace.json）；
 * - 崩溃恢复（§9.4 第 1 条）：hash 失配而内容自校验通过时就地重建
 *   workspace.json hash、分配新 revision（identityRevision 就地保留）、
 *   写 recovery 审计；内容不可读 → degraded，不折叠为空记忆（§6.6）。
 */
import fs from "node:fs";
import path from "node:path";
import { AtomicLockCoordinator } from "../../storage/locks/atomic-lock-coordinator.js";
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
import { WORKSPACE_FILES } from "../domain/workspace-memory.js";
import type {
  DailyEntryRef,
  WorkspaceFileName,
  WorkspaceMemory,
  WorkspaceMeta,
} from "../domain/workspace-memory.js";
import type { ManagedFileSnapshot } from "../domain/master-memory.js";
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
      /** true＝本次加载触发了 §9.4 第 1 条 hash 重建。 */
      readonly recovered: boolean;
    }
  | { readonly ok: false; readonly degraded: true; readonly error: string };

export interface WorkspaceWriteRequest {
  readonly workspaceId: WorkspaceId;
  readonly fileName: WorkspaceWritableFile;
  readonly content: string;
  /** CAS 基准：与当前 workspace.json revision 不匹配时写入必须失败。 */
  readonly baseRevision: Revision;
  /** 审计用写入原因（政策层强制携带，§6.8）。 */
  readonly reason: string;
}

export interface WorkspaceStoreOptions {
  readonly lockCoordinator?: AtomicLockCoordinator;
  readonly lockWaitMs?: number;
  readonly lockStaleMs?: number;
  readonly clock?: () => number;
}

export class WorkspaceStore {
  readonly layout: MemoryLayout;
  readonly registry: RegistryLayout;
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
  }

  private withWorkspaceLock<T>(workspaceId: WorkspaceId, fn: () => T): T {
    const lease = acquireLockWithWait(
      this.locks,
      workspaceLockKey(workspaceId),
      this.lockWaitMs,
      this.lockStaleMs,
    );
    try {
      return fn();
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

  /**
   * 快照加载。文件缺失且记录 hash 为空串 hash → 视为空内容（注册后未
   * ensureWorkspace 的合法状态）；hash 失配而内容可读 → §9.4 第 1 条恢复；
   * 内容丢失（缺失但记录非空）或不可读 → degraded。
   */
  load(workspaceId: WorkspaceId): WorkspaceLoadResult {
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
    if (mismatch) {
      effectiveMeta = this.withWorkspaceLock(workspaceId, () => {
        const current = readWorkspaceMeta(this.registry, workspaceId);
        if (!current) throw new Error(`workspace.json disappeared during recovery: ${workspaceId}`);
        const hashes = { ...current.hashes };
        let stillMismatch = false;
        for (const name of WORKSPACE_FILES) {
          // 锁内重读，避免与并发写者竞争产生过期 hash。
          const read = readManagedFile(this.layout.workspaceFilePath(workspaceId, name), name);
          if (read.kind === "ok") {
            snapshots.set(name, read.snapshot);
            if (read.snapshot.hash !== current.hashes[name]) {
              hashes[name] = read.snapshot.hash;
              stillMismatch = true;
            }
          }
        }
        if (!stillMismatch) return current;
        const epochMs = this.clock();
        // §9.4 第 1 条：identityRevision 就地保留，revision 分配新值。
        const rebuilt: WorkspaceMeta = {
          ...current,
          revision: current.revision + 1,
          hashes,
          updatedAt: nowSingaporeIso(epochMs),
        };
        this.writeMetaLocked(rebuilt);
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
        recovered = true;
        return rebuilt;
      });
    }

    return {
      ok: true,
      recovered,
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
   * baseRevision ≠ 当前 revision → 拒绝并返回当前 revision 供重试；
   * 成功后 revision＋1（identityRevision 不变——内容写入不触发投影，§6.3），
   * workspace.json 与审计在同一锁持有期内更新。
   */
  write(request: WorkspaceWriteRequest): BackendWriteResult {
    return this.withWorkspaceLock(request.workspaceId, () => {
      const meta = readWorkspaceMeta(this.registry, request.workspaceId);
      if (!meta) {
        return {
          ok: false,
          revision: 0,
          readBackVerified: false,
          durability: "full" as const,
          error: `workspace.json missing for ${request.workspaceId}; register the workspace first`,
        };
      }
      if (meta.revision !== request.baseRevision) {
        return {
          ok: false,
          revision: meta.revision,
          readBackVerified: false,
          durability: "full" as const,
          error: `revision CAS conflict: expected base ${request.baseRevision}, on-disk ${meta.revision}`,
        };
      }
      const epochMs = this.clock();
      const fileWrite = atomicWriteFileSync(
        this.layout.workspaceFilePath(request.workspaceId, request.fileName),
        request.content,
      );
      const next: WorkspaceMeta = {
        ...meta,
        revision: meta.revision + 1,
        hashes: { ...meta.hashes, [request.fileName]: fileWrite.sha256 },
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
        },
        epochMs,
      );
      return {
        ok: true,
        revision: next.revision,
        readBackVerified: true, // atomicWriteFileSync 回读 hash 校验失败会抛错
        durability,
        error: null,
      };
    });
  }

  /**
   * daily 写入（模型可自主写入层，Phase 5 加 scanner 门禁）。
   * 整文件原子替换；不 bump 内容 revision，审计单独记录。
   */
  writeDaily(workspaceId: WorkspaceId, date: string, content: string): BackendWriteResult {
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
    if (!isValidDailyDate(date)) return null;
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
