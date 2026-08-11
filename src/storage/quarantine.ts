/**
 * 损坏隔离区 `quarantine/`（02-架构方案 §9.4 第 1 条、§13 proposal 过期）。
 *
 * 内容文件截断／损坏时隔离到 quarantine/ 并从 backups/ 回退；隔离动作
 * 写审计。隔离是搬移而非删除——原始字节保留供人工检视，绝不静默丢弃。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { appendAuditLineSync, singaporeMonth } from "./registry/atomic-file.js";

export class QuarantineStore {
  readonly quarantineDir: string;
  private readonly auditDir: string;
  private readonly clock: () => number;

  constructor(storageRoot: string, options: { readonly clock?: () => number } = {}) {
    const root = path.resolve(storageRoot);
    this.quarantineDir = path.join(root, "quarantine");
    this.auditDir = path.join(root, "audit");
    this.clock = options.clock ?? Date.now;
  }

  /**
   * 把 filePath 搬入隔离区，返回隔离后的路径；文件不存在返回 null。
   * 审计事件 `quarantine`（reason＋原路径＋隔离路径）。
   */
  quarantineFile(filePath: string, reason: string): string | null {
    const epochMs = this.clock();
    if (!fs.existsSync(filePath)) return null;
    fs.mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
    const name = `${singaporeMonth(epochMs)}-${epochMs}-${path.basename(filePath)}-${crypto
      .randomBytes(4)
      .toString("hex")}`;
    const target = path.join(this.quarantineDir, name);
    fs.renameSync(filePath, target);
    fs.chmodSync(target, 0o600);
    appendAuditLineSync(
      this.auditDir,
      { event: "quarantine", reason, from: filePath, to: target },
      epochMs,
    );
    return target;
  }
}
