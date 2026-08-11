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
const DEFAULT_MASTER_CONTENT: Readonly<Record<MasterFileName, string>> = {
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
    }
  | { readonly ok: false; readonly degraded: true; readonly error: string };

export interface MasterWriteRequest {
  readonly fileName: MasterFileName;
  readonly content: string;
  /** CAS 基准：与当前 manifest.revision 不匹配时写入必须失败（§8.2）。 */
  readonly baseRevision: Revision;
  /** 审计用写入原因（政策层强制携带，§6.8）。 */
  readonly reason: string;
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
  }

  private withMasterLock<T>(fn: () => T): T {
    const lease = acquireLockWithWait(this.locks, MASTER_LOCK_KEY, this.lockWaitMs, this.lockStaleMs);
    try {
      return fn();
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
  ): { manifest: MasterManifest; durability: Durability } {
    const manifest: MasterManifest = {
      schemaVersion: MASTER_SCHEMA_VERSION,
      revision,
      hashes,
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
    const mismatch =
      !manifest || MASTER_FILES.some((name) => manifest!.hashes[name] !== snapshots.get(name)!.hash);
    if (mismatch) {
      // 内容文件全部可读（自校验通过）：判定为 rename 后 manifest 更新前
      // 崩溃或外部编辑，就地重建 manifest、分配新 revision、写 recovery 审计。
      manifest = this.withMasterLock(() => {
        const current = this.readManifest();
        const hashes = {} as Record<MasterFileName, string>;
        // 锁内重读，避免与并发写者竞争产生过期 hash。
        for (const name of MASTER_FILES) {
          const read = readManagedFile(this.layout.masterFilePath(name), name);
          if (read.kind !== "ok") {
            throw new Error(`master file became unreadable during recovery: ${name}`);
          }
          snapshots.set(name, read.snapshot);
          hashes[name] = read.snapshot.hash;
        }
        const stillMismatch =
          !current || MASTER_FILES.some((name) => current.hashes[name] !== hashes[name]);
        if (!stillMismatch) return current!;
        const epochMs = this.clock();
        const revision = current ? current.revision + 1 : 1;
        const { manifest: rebuilt } = this.writeManifestLocked(hashes, revision, epochMs);
        appendAuditLineSync(
          this.auditDir,
          {
            event: "master-recovery",
            revision,
            reason: current ? "manifest-hash-mismatch" : "manifest-missing",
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
   * baseRevision ≠ 当前 manifest.revision → 拒绝并返回当前 revision 供重试；
   * 成功后 manifest revision＋1，manifest 与审计在同一锁持有期内更新。
   */
  write(request: MasterWriteRequest): BackendWriteResult {
    return this.withMasterLock(() => {
      const manifest = this.readManifest();
      if (!manifest) {
        return {
          ok: false,
          revision: 0,
          readBackVerified: false,
          durability: "full" as const,
          error: "master manifest missing: initialize master before writing",
        };
      }
      if (manifest.revision !== request.baseRevision) {
        return {
          ok: false,
          revision: manifest.revision,
          readBackVerified: false,
          durability: "full" as const,
          error: `revision CAS conflict: expected base ${request.baseRevision}, on-disk ${manifest.revision}`,
        };
      }
      const epochMs = this.clock();
      const fileWrite = atomicWriteFileSync(
        this.layout.masterFilePath(request.fileName),
        request.content,
      );
      const hashes: Record<MasterFileName, string> = {
        ...manifest.hashes,
        [request.fileName]: fileWrite.sha256,
      };
      const nextRevision = manifest.revision + 1;
      const manifestWrite = this.writeManifestLocked(hashes, nextRevision, epochMs);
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
        },
        epochMs,
      );
      return {
        ok: true,
        revision: nextRevision,
        readBackVerified: true, // atomicWriteFileSync 回读 hash 校验失败会抛错
        durability,
        error: null,
      };
    });
  }
}
