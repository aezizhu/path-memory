/**
 * Master Memory Service（02-架构方案 §6.4，03-完整开发计划 Phase 4 工作项 1）。
 *
 * - 内容 Markdown（BASE_IDENTITY／USER／PRINCIPLES／MEMORY）是唯一真相源；
 *   `master/manifest.json` 为派生数据（schema、revision、hash、更新时间）。
 * - 主层在普通 workspace 中只读；本 store 的 write 入口仅供管理员命令、
 *   迁移器与经确认的 promote／forget proposal 调用（政策执法在 Phase 5）。
 * - 写入走 §9.2 八步原子写协议（temp 0600＋双 fsync＋rename＋回读 hash），
 *   CAS：携带 base revision，失配即拒绝（§8.2）；manifest 更新与审计在
 *   同一锁持有期内完成（§9.2 第 8 步）。
 * - 崩溃恢复（§9.4 第 1 条）：manifest 缺失／hash 失配而内容文件自校验
 *   通过时，就地重建 manifest、分配新 revision、写 recovery 审计；
 *   内容不可读时进入 degraded，绝不当作空记忆（§6.6）。
 */
import fs from "node:fs";
import { AtomicLockCoordinator } from "../../storage/locks/atomic-lock-coordinator.js";
import type { AtomicLockLease } from "../../storage/locks/atomic-lock-coordinator.js";
import { acquireLockWithWait } from "../../storage/markdown/lock-wait.js";
import { memoryLayout, MASTER_LOCK_KEY } from "../../storage/markdown/memory-layout.js";
import type { MemoryLayout } from "../../storage/markdown/memory-layout.js";
import { readManagedFile } from "../../storage/markdown/managed-file.js";
import {
  appendAuditLineSync,
  atomicWriteFileSync,
  nowSingaporeIso,
  sha256Hex,
} from "../../storage/registry/atomic-file.js";
import type { Durability } from "../../storage/registry/atomic-file.js";
import { registryLayout } from "../../storage/registry/registry-paths.js";
import { BackupStore } from "../../storage/backups.js";
import type { BackupKind } from "../../storage/backups.js";
import type { QuarantineStore } from "../../storage/quarantine.js";
import { MASTER_FILES } from "../domain/master-memory.js";
import type {
  ManagedFileSnapshot,
  MasterFileName,
  MasterManifest,
  MasterMemory,
} from "../domain/master-memory.js";
import type { Revision } from "../domain/ids.js";
import type { BackendWriteResult } from "../ports/memory-backend-port.js";

const MASTER_SCHEMA_VERSION = 1;

/** 初始化时的默认内容（§6.4 各文件职责的最小骨架）。 */
export const DEFAULT_MASTER_CONTENT: Readonly<Record<MasterFileName, string>> = {
  "BASE_IDENTITY.md": "# Base Identity\n\n（所有新 Agent 的默认 Pi 身份基线。）\n",
  "USER.md": "# User\n\n（Aezi 的稳定资料与偏好。）\n",
  "PRINCIPLES.md": "# Protected Principles\n\n（跨工作区通用原则、安全与隐私约束。）\n",
  "MEMORY.md": "# Master Long-term Memory\n\n（经确认的跨项目长期知识。）\n",
};

export type MasterLoadResult =
  | {
      readonly ok: true;
      readonly value: MasterMemory;
      /** true＝本次加载触发了 §9.4 第 1 条 manifest 重建。 */
      readonly recovered: boolean;
      /** true＝本次加载检测到 out-of-band 手工编辑（§9.4 第 2 条）。 */
      readonly externalEdit: boolean;
    }
  | { readonly ok: false; readonly degraded: true; readonly error: string };

/** 写结果：BackendWriteResult ＋ 同锁期备份 id（未要求备份为 null）。 */
export interface MasterWriteResult extends BackendWriteResult {
  readonly backupId: string | null;
}

export interface MasterWriteRequest {
  readonly fileName: MasterFileName;
  readonly content: string;
  /** CAS 基准：与当前 manifest.revision 不匹配时写入必须失败（§8.2）。 */
  readonly baseRevision: Revision;
  /** 审计用写入原因（政策层强制携带，§6.8）。 */
  readonly reason: string;
  /** 覆盖／删除类写入的同锁期备份要求（§9.3；政策层决定）。 */
  readonly backup?: { readonly kind: BackupKind; readonly reason: string };
}

export interface MasterStoreOptions {
  readonly lockCoordinator?: AtomicLockCoordinator;
  readonly lockWaitMs?: number;
  readonly lockStaleMs?: number;
  readonly clock?: () => number;
}

function parseManifest(raw: string): MasterManifest | null {
  try {
    const parsed = JSON.parse(raw) as MasterManifest;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      parsed.schemaVersion !== MASTER_SCHEMA_VERSION ||
      !Number.isInteger(parsed.revision) ||
      parsed.revision < 0 ||
      typeof parsed.hashes !== "object" ||
      parsed.hashes === null
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export class MasterStore {
  readonly layout: MemoryLayout;
  readonly backups: BackupStore;
  private readonly auditDir: string;
  private readonly locks: AtomicLockCoordinator;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;
  private readonly clock: () => number;

  constructor(storageRoot: string, options: MasterStoreOptions = {}) {
    this.layout = memoryLayout(storageRoot);
    const reg = registryLayout(storageRoot);
    this.auditDir = reg.auditDir;
    this.locks = options.lockCoordinator ?? AtomicLockCoordinator.shared(reg.locksDbPath);
    this.lockWaitMs = options.lockWaitMs ?? 10_000;
    this.lockStaleMs = options.lockStaleMs ?? 30_000;
    this.clock = options.clock ?? Date.now;
    this.backups = new BackupStore(storageRoot, { clock: this.clock });
  }

  private withMasterLock<T>(fn: (lease: AtomicLockLease) => T): T {
    const lease = acquireLockWithWait(this.locks, MASTER_LOCK_KEY, this.lockWaitMs, this.lockStaleMs);
    try {
      return fn(lease);
    } finally {
      lease.release();
    }
  }

  private readManifest(): MasterManifest | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.layout.masterManifestPath, "utf-8");
    } catch {
      return null;
    }
    return parseManifest(raw);
  }

  private writeManifestLocked(
    hashes: Record<MasterFileName, string>,
    revision: Revision,
    epochMs: number,
    mtimes?: Partial<Record<MasterFileName, number>>,
  ): { manifest: MasterManifest; durability: Durability } {
    const manifest: MasterManifest = {
      schemaVersion: MASTER_SCHEMA_VERSION,
      revision,
      hashes,
      ...(mtimes !== undefined ? { mtimes } : {}),
      updatedAt: nowSingaporeIso(epochMs),
    };
    const result = atomicWriteFileSync(
      this.layout.masterManifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    return { manifest, durability: result.durability };
  }

  /**
   * 初始化（幂等）：补齐缺失内容文件（缺失者写默认骨架）并确保 manifest
   * 存在；已初始化时零写入。首次建立 manifest revision＝0。
   */
  ensureMaster(): MasterManifest {
    return this.withMasterLock(() => {
      fs.mkdirSync(this.layout.masterDir, { recursive: true, mode: 0o700 });
      const epochMs = this.clock();
      let createdAny = false;
      const hashes = {} as Record<MasterFileName, string>;
      for (const name of MASTER_FILES) {
        const filePath = this.layout.masterFilePath(name);
        const read = readManagedFile(filePath, name);
        if (read.kind === "ok") {
          hashes[name] = read.snapshot.hash;
          continue;
        }
        const content = DEFAULT_MASTER_CONTENT[name];
        atomicWriteFileSync(filePath, content);
        hashes[name] = sha256Hex(content);
        createdAny = true;
      }
      const existing = this.readManifest();
      if (existing && !createdAny) return existing;
      const revision = existing ? existing.revision + 1 : 0;
      const { manifest } = this.writeManifestLocked(hashes, revision, epochMs);
      appendAuditLineSync(
        this.auditDir,
        { event: "master-init", revision, createdFiles: createdAny },
        epochMs,
      );
      return manifest;
    });
  }

  /**
   * 快照加载。manifest 缺失／hash 失配而内容自校验通过 → §9.4 第 1 条
   * 恢复路径（锁内重建 manifest＋新 revision＋recovery 审计）；
   * 任一内容文件不可读或未初始化 → degraded（不折叠为空记忆）。
   */
  load(): MasterLoadResult {
    const snapshots = new Map<MasterFileName, ManagedFileSnapshot>();
    for (const name of MASTER_FILES) {
      const read = readManagedFile(this.layout.masterFilePath(name), name);
      if (read.kind === "missing") {
        return {
          ok: false,
          degraded: true,
          error: `master file missing: ${name}（run ensureMaster / initialize first）`,
        };
      }
      if (read.kind === "error") {
        return { ok: false, degraded: true, error: `master file unreadable: ${name}: ${read.error}` };
      }
      snapshots.set(name, read.snapshot);
    }

    let manifest = this.readManifest();
    let recovered = false;
    let externalEdit = false;
    const mismatch =
      !manifest || MASTER_FILES.some((name) => manifest!.hashes[name] !== snapshots.get(name)!.hash);
    if (mismatch) {
      // 内容文件全部可读（自校验通过）：判定为 rename 后 manifest 更新前
      // 崩溃（§9.4 第 1 条）或 out-of-band 手工编辑（第 2 条，记录的
      // mtime 存在且失配），就地重建 manifest、分配新 revision、写审计。
      manifest = this.withMasterLock(() => {
        const current = this.readManifest();
        const hashes = {} as Record<MasterFileName, string>;
        const mtimes: Partial<Record<MasterFileName, number>> = { ...(current?.mtimes ?? {}) };
        const externalEditFiles: MasterFileName[] = [];
        const recoveryFiles: MasterFileName[] = [];
        // 锁内重读，避免与并发写者竞争产生过期 hash。
        for (const name of MASTER_FILES) {
          const read = readManagedFile(this.layout.masterFilePath(name), name);
          if (read.kind !== "ok") {
            throw new Error(`master file became unreadable during recovery: ${name}`);
          }
          snapshots.set(name, read.snapshot);
          hashes[name] = read.snapshot.hash;
          if (current && current.hashes[name] !== read.snapshot.hash) {
            const recordedMtime = current.mtimes?.[name];
            (recordedMtime !== undefined && recordedMtime !== read.snapshot.mtimeMs
              ? externalEditFiles
              : recoveryFiles
            ).push(name);
          }
          mtimes[name] = read.snapshot.mtimeMs;
        }
        const stillMismatch =
          !current || MASTER_FILES.some((name) => current.hashes[name] !== hashes[name]);
        if (!stillMismatch) return current!;
        const epochMs = this.clock();
        const revision = current ? current.revision + 1 : 1;
        const { manifest: rebuilt } = this.writeManifestLocked(hashes, revision, epochMs, mtimes);
        if (externalEditFiles.length > 0) {
          appendAuditLineSync(
            this.auditDir,
            { event: "external-edit", layer: "master", files: externalEditFiles, revision },
            epochMs,
          );
          externalEdit = true;
        }
        if (!current || recoveryFiles.length > 0) {
          appendAuditLineSync(
            this.auditDir,
            {
              event: "master-recovery",
              revision,
              reason: current ? "manifest-hash-mismatch" : "manifest-missing",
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
      value: {
        manifest: manifest!,
        baseIdentity: snapshots.get("BASE_IDENTITY.md")!,
        user: snapshots.get("USER.md")!,
        principles: snapshots.get("PRINCIPLES.md")!,
        memory: snapshots.get("MEMORY.md")!,
      },
    };
  }

  /**
   * CAS 写入（§9.2 全 8 步；调用方已完成政策授权与内容扫描）。
   * - 写前外部编辑检测（§9.4 第 2 条）：目标文件磁盘 hash 与 manifest
   *   记录失配 → 本次 CAS 失败并吸收该编辑（bump revision＋审计），
   *   返回新 revision 供重试——绝不覆盖人为改动；
   * - baseRevision ≠ 当前 manifest.revision → 拒绝并返回当前 revision；
   * - 要求备份时在同一锁持有期内先落 backups/（§9.3）；
   * - 成功后 manifest revision＋1，manifest 与审计在同一锁持有期内更新。
   */
  write(request: MasterWriteRequest): MasterWriteResult {
    return this.withMasterLock((lease) => {
      const fail = (revision: Revision, error: string): MasterWriteResult => ({
        ok: false,
        revision,
        readBackVerified: false,
        durability: "full",
        error,
        backupId: null,
      });
      const manifest = this.readManifest();
      if (!manifest) {
        return fail(0, "master manifest missing: initialize master before writing");
      }

      // §9.4 第 2 条：CAS 写前比对目标文件 mtime＋hash 与 manifest 记录。
      const filePath = this.layout.masterFilePath(request.fileName);
      const onDisk = readManagedFile(filePath, request.fileName);
      const epochMs = this.clock();
      if (onDisk.kind === "ok" && onDisk.snapshot.hash !== manifest.hashes[request.fileName]) {
        const recordedMtime = manifest.mtimes?.[request.fileName];
        const external = recordedMtime !== undefined && recordedMtime !== onDisk.snapshot.mtimeMs;
        const hashes: Record<MasterFileName, string> = {
          ...manifest.hashes,
          [request.fileName]: onDisk.snapshot.hash,
        };
        const mtimes: Partial<Record<MasterFileName, number>> = {
          ...(manifest.mtimes ?? {}),
          [request.fileName]: onDisk.snapshot.mtimeMs,
        };
        const absorbedRevision = manifest.revision + 1;
        this.writeManifestLocked(hashes, absorbedRevision, epochMs, mtimes);
        appendAuditLineSync(
          this.auditDir,
          {
            event: external ? "external-edit" : "master-recovery",
            layer: "master",
            files: [request.fileName],
            revision: absorbedRevision,
            reason: "cas-write-precheck",
          },
          epochMs,
        );
        return fail(
          absorbedRevision,
          `external edit detected on ${request.fileName}: on-disk content differs from manifest; ` +
            `edit absorbed as revision ${absorbedRevision} — re-read and retry (§9.4 rule 2)`,
        );
      }

      if (manifest.revision !== request.baseRevision) {
        return fail(
          manifest.revision,
          `revision CAS conflict: expected base ${request.baseRevision}, on-disk ${manifest.revision}`,
        );
      }

      // §9.3：备份与内容修改在同一锁持有期内完成。
      let backupId: string | null = null;
      if (request.backup) {
        const record = this.backups.create({
          layer: "master",
          workspaceId: null,
          fileName: request.fileName,
          content: onDisk.kind === "ok" ? onDisk.snapshot.content : "",
          revision: manifest.revision,
          kind: request.backup.kind,
          reason: request.backup.reason,
        });
        backupId = record.backupId;
      }

      // §9.1 fence（atomic-lock-coordinator.isCurrentOwner）：staleMs 过期的
      // 持锁者会被合法夺锁（tryAcquire）。若本写事务中途被挂起而 peer 已夺锁
      // 并提交了新 revision，上面基于 early-read 的 CAS 会以过期快照通过、
      // 覆盖 peer 的已提交写。故在原子发布前重读 manifest＋校验仍持锁（对齐
      // RegistryStore.saveLocked），失配即放弃并返回当前 revision 供重试。
      const fenced = this.readManifest();
      if (
        !this.locks.isCurrentOwner(MASTER_LOCK_KEY, lease.token) ||
        !fenced ||
        fenced.revision !== manifest.revision
      ) {
        return fail(
          fenced?.revision ?? manifest.revision,
          `lock lease taken over during write (holder suspended past stale window); ` +
            `on-disk revision ${fenced?.revision ?? "unknown"} — re-read and retry (§9.1)`,
        );
      }

      const fileWrite = atomicWriteFileSync(filePath, request.content);
      const writtenMtime = fs.statSync(filePath).mtimeMs;
      const hashes: Record<MasterFileName, string> = {
        ...manifest.hashes,
        [request.fileName]: fileWrite.sha256,
      };
      const mtimes: Partial<Record<MasterFileName, number>> = {
        ...(manifest.mtimes ?? {}),
        [request.fileName]: writtenMtime,
      };
      const nextRevision = manifest.revision + 1;
      const manifestWrite = this.writeManifestLocked(hashes, nextRevision, epochMs, mtimes);
      const durability: Durability =
        fileWrite.durability === "reduced" || manifestWrite.durability === "reduced"
          ? "reduced"
          : "full";
      appendAuditLineSync(
        this.auditDir,
        {
          event: "master-write",
          file: request.fileName,
          revision: nextRevision,
          hash: fileWrite.sha256,
          reason: request.reason,
          ...(backupId !== null ? { backupId } : {}),
        },
        epochMs,
      );
      return {
        ok: true,
        revision: nextRevision,
        readBackVerified: true, // atomicWriteFileSync 回读 hash 校验失败会抛错
        durability,
        error: null,
        backupId,
      };
    });
  }

  /**
   * §9.4 第 1 条（quarantine 分支）：master 内容文件截断／损坏时——
   * 隔离到 quarantine/ 并从 backups/ 回退（恢复＝携带 base revision 的
   * 写入，§9.3）。无备份不伪造内容：保持 degraded（read-only recovery）。
   */
  repairContentFile(
    fileName: MasterFileName,
    quarantine: QuarantineStore,
  ): { readonly restored: boolean; readonly backupId: string | null; readonly error: string | null } {
    return this.withMasterLock(() => {
      const manifest = this.readManifest();
      if (!manifest) {
        return { restored: false, backupId: null, error: "master manifest missing" };
      }
      const filePath = this.layout.masterFilePath(fileName);
      const read = readManagedFile(filePath, fileName);
      const corrupt = read.kind === "error" || read.kind === "missing";
      if (!corrupt) {
        return { restored: false, backupId: null, error: null }; // 无需修复（幂等）
      }
      quarantine.quarantineFile(filePath, `master content file corrupt: ${fileName}`);

      const backup = this.backups.list({ layer: "master", fileName })[0] ?? null;
      if (!backup) {
        return {
          restored: false,
          backupId: null,
          error: `no backup available for ${fileName}; master stays read-only (degraded)`,
        };
      }
      const epochMs = this.clock();
      const fileWrite = atomicWriteFileSync(filePath, backup.content);
      const writtenMtime = fs.statSync(filePath).mtimeMs;
      const hashes: Record<MasterFileName, string> = {
        ...manifest.hashes,
        [fileName]: fileWrite.sha256,
      };
      const mtimes: Partial<Record<MasterFileName, number>> = {
        ...(manifest.mtimes ?? {}),
        [fileName]: writtenMtime,
      };
      const nextRevision = manifest.revision + 1;
      this.writeManifestLocked(hashes, nextRevision, epochMs, mtimes);
      appendAuditLineSync(
        this.auditDir,
        {
          event: "recovery-restore",
          layer: "master",
          file: fileName,
          backupId: backup.backupId,
          revision: nextRevision,
          hash: fileWrite.sha256,
        },
        epochMs,
      );
      return { restored: true, backupId: backup.backupId, error: null };
    });
  }
}
