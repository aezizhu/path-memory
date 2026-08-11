/**
 * 中央备份库 `backups/`（02-架构方案 §9.3，03-完整开发计划 Phase 5 工作项 5）。
 *
 * - 结构变更、覆盖、删除和迁移前创建版本备份；备份保存在中央 backups/，
 *   不放业务项目；
 * - 备份记录携带对应 revision 与 hash；备份、内容修改与 manifest 更新在
 *   同一次锁持有期内完成（由 store 层在锁内调用本模块）；
 * - 从备份恢复视为一次携带 base revision 的普通写入，走确认＋CAS 流程
 *  （GovernanceService.restore）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Revision, WorkspaceId } from "../core/domain/ids.js";
import { atomicWriteFileSync, nowSingaporeIso, sha256Hex } from "./registry/atomic-file.js";

export type BackupKind = "forget" | "overwrite" | "migration" | "pre-recovery";

export interface BackupRecord {
  readonly schemaVersion: number;
  readonly backupId: string;
  readonly layer: "master" | "workspace";
  /** master 层为 null。 */
  readonly workspaceId: WorkspaceId | null;
  readonly fileName: string;
  /** 备份时的完整文件内容。 */
  readonly content: string;
  /** `sha256:...`（content 的 hash）。 */
  readonly hash: string;
  /** 备份时目标层的当前 revision（写入前）。 */
  readonly revision: Revision;
  /** workspace 层备份时的 identityRevision（§9.4 第 1 条重建取值用）；master 为 null。 */
  readonly identityRevision: number | null;
  readonly kind: BackupKind;
  readonly reason: string;
  readonly createdAt: string;
}

const BACKUP_SCHEMA_VERSION = 1;

export class BackupStore {
  readonly backupsDir: string;
  private readonly clock: () => number;

  constructor(storageRoot: string, options: { readonly clock?: () => number } = {}) {
    this.backupsDir = path.join(path.resolve(storageRoot), "backups");
    this.clock = options.clock ?? Date.now;
  }

  /**
   * 创建备份记录（原子写 0600）。调用方（store 层）须已持目标层锁，
   * 保证备份与内容修改在同一锁持有期内（§9.3）。
   */
  create(input: {
    readonly layer: "master" | "workspace";
    readonly workspaceId: WorkspaceId | null;
    readonly fileName: string;
    readonly content: string;
    readonly revision: Revision;
    readonly identityRevision?: number | null;
    readonly kind: BackupKind;
    readonly reason: string;
  }): BackupRecord {
    const epochMs = this.clock();
    const scope = input.layer === "master" ? "master" : input.workspaceId ?? "workspace";
    const backupId = `${epochMs}-${scope}-${input.fileName.replace(/[^A-Za-z0-9._-]/g, "_")}-${crypto
      .randomBytes(4)
      .toString("hex")}`;
    const record: BackupRecord = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      backupId,
      layer: input.layer,
      workspaceId: input.workspaceId,
      fileName: input.fileName,
      content: input.content,
      hash: sha256Hex(input.content),
      revision: input.revision,
      identityRevision: input.identityRevision ?? null,
      kind: input.kind,
      reason: input.reason,
      createdAt: nowSingaporeIso(epochMs),
    };
    atomicWriteFileSync(this.recordPath(backupId), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  recordPath(backupId: string): string {
    // backupId 由本模块生成（白名单字符）；防御性再过滤一次分隔符。
    return path.join(this.backupsDir, `${backupId.replace(/[/\\]/g, "_")}.json`);
  }

  read(backupId: string): BackupRecord | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.recordPath(backupId), "utf-8");
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as BackupRecord;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        parsed.schemaVersion !== BACKUP_SCHEMA_VERSION ||
        typeof parsed.content !== "string" ||
        typeof parsed.fileName !== "string"
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  /** 按范围列出（新→旧）。 */
  list(filter: {
    readonly layer?: "master" | "workspace";
    readonly workspaceId?: WorkspaceId;
    readonly fileName?: string;
    readonly kind?: BackupKind;
  } = {}): BackupRecord[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.backupsDir);
    } catch {
      return [];
    }
    const records: BackupRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const record = this.read(name.slice(0, -5));
      if (!record) continue;
      if (filter.layer !== undefined && record.layer !== filter.layer) continue;
      if (filter.workspaceId !== undefined && record.workspaceId !== filter.workspaceId) continue;
      if (filter.fileName !== undefined && record.fileName !== filter.fileName) continue;
      if (filter.kind !== undefined && record.kind !== filter.kind) continue;
      records.push(record);
    }
    // backupId 前缀是 epoch ms，字典序即时间序；新→旧。
    return records.sort((a, b) => b.backupId.localeCompare(a.backupId));
  }
}
