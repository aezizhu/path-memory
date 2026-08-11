/**
 * Handoff store 物理布局（02-架构方案 §5.1 `handoffs/` 段／§10.2）。
 *
 * - envelope：`handoffs/<stateDir>/<handoffId>.json`（0600）；
 *   `status` 字段是唯一权威，pending/／running/／terminal/ 目录仅为派生
 *   索引，转换协议＝持锁 → 写 status → atomic rename 移动文件 → 释放；
 * - 任务文件：`handoffs/running/<handoffId>/task.prompt`（0600，§10.3——
 *   路径固定，与 envelope 文件同名目录并存不冲突）；
 * - 归档：`handoffs/archive/`（terminal 保留期到期后移入并审计，§11.5）。
 */
import path from "node:path";
import type { HandoffStatus } from "../core/domain/handoff.js";

/** handoff 全局锁 key（创建／去重／并发计数在此锁内执法，§10.5）。 */
export const HANDOFFS_LOCK_KEY = "handoffs";

/** 单 handoff 锁 key（§9.1 锁粒度：每个 handoff 一把）。 */
export function handoffLockKey(handoffId: string): string {
  return `handoff:${handoffId}`;
}

/** 三个派生索引目录名＋归档目录名。 */
export const HANDOFF_STATE_DIRS = ["pending", "running", "terminal"] as const;
export type HandoffStateDir = (typeof HANDOFF_STATE_DIRS)[number];

/** status → 派生索引目录（accepted 仍留 pending/，§10.2 目录仅三个）。 */
export function stateDirOf(status: HandoffStatus): HandoffStateDir {
  switch (status) {
    case "pending":
    case "accepted":
      return "pending";
    case "running":
      return "running";
    case "completed":
    case "failed":
    case "cancelled":
      return "terminal";
  }
}

export interface HandoffLayout {
  readonly storageRoot: string;
  readonly handoffsDir: string;
  readonly archiveDir: string;
  stateDir(dir: HandoffStateDir): string;
  envelopePath(dir: HandoffStateDir, handoffId: string): string;
  archivedEnvelopePath(handoffId: string): string;
  /** `handoffs/running/<handoffId>/`（任务文件目录，0700）。 */
  taskDir(handoffId: string): string;
  /** `handoffs/running/<handoffId>/task.prompt`（0600，argv 不携带正文）。 */
  taskPromptPath(handoffId: string): string;
}

export function handoffLayout(storageRoot: string): HandoffLayout {
  const root = path.resolve(storageRoot);
  const handoffsDir = path.join(root, "handoffs");
  const stateDir = (dir: HandoffStateDir): string => path.join(handoffsDir, dir);
  return {
    storageRoot: root,
    handoffsDir,
    archiveDir: path.join(handoffsDir, "archive"),
    stateDir,
    envelopePath: (dir, handoffId) => path.join(stateDir(dir), `${handoffId}.json`),
    archivedEnvelopePath: (handoffId) => path.join(handoffsDir, "archive", `${handoffId}.json`),
    taskDir: (handoffId) => path.join(handoffsDir, "running", handoffId),
    taskPromptPath: (handoffId) => path.join(handoffsDir, "running", handoffId, "task.prompt"),
  };
}
