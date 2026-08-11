/**
 * Master／Workspace 内容文件的物理布局（02-架构方案 §5.1）。
 *
 * 与 registry-paths.ts 平行：Registry 相关路径归 S3，本文件只推导
 * master/ 与 workspaces/<uuid>/ 下内容文件的路径。storageRoot 由调用方
 * 注入（生产默认 `~/.pi/agent/workspace-memory/`，测试一律沙箱临时目录）。
 */
import path from "node:path";
import type { MasterFileName } from "../../core/domain/master-memory.js";
import type { WorkspaceFileName } from "../../core/domain/workspace-memory.js";

/** Master 层锁 key（§9.1 锁粒度：Registry、每个 workspace、Master、每个 handoff）。 */
export const MASTER_LOCK_KEY = "master";

export interface MemoryLayout {
  readonly storageRoot: string;
  readonly masterDir: string;
  /** `master/manifest.json`（派生数据；内容 Markdown 是唯一真相源，§9.4）。 */
  readonly masterManifestPath: string;
  masterFilePath(name: MasterFileName): string;
  workspaceDir(workspaceId: string): string;
  workspaceFilePath(workspaceId: string, name: WorkspaceFileName): string;
  /** `workspaces/<uuid>/daily/`（按需检索，不全量注入，§6.5）。 */
  workspaceDailyDir(workspaceId: string): string;
  workspaceDailyPath(workspaceId: string, date: string): string;
  /** `workspaces/<uuid>/proposals/`。 */
  workspaceProposalsDir(workspaceId: string): string;
  /** `workspaces/<uuid>/handoff-artifacts/`（目录 0700，§6.5／§11.5）。 */
  workspaceHandoffArtifactsDir(workspaceId: string): string;
}

export function memoryLayout(storageRoot: string): MemoryLayout {
  const root = path.resolve(storageRoot);
  const masterDir = path.join(root, "master");
  const workspacesDir = path.join(root, "workspaces");
  const workspaceDir = (workspaceId: string): string => path.join(workspacesDir, workspaceId);
  return {
    storageRoot: root,
    masterDir,
    masterManifestPath: path.join(masterDir, "manifest.json"),
    masterFilePath: (name) => path.join(masterDir, name),
    workspaceDir,
    workspaceFilePath: (workspaceId, name) => path.join(workspaceDir(workspaceId), name),
    workspaceDailyDir: (workspaceId) => path.join(workspaceDir(workspaceId), "daily"),
    workspaceDailyPath: (workspaceId, date) =>
      path.join(workspaceDir(workspaceId), "daily", `${date}.md`),
    workspaceProposalsDir: (workspaceId) => path.join(workspaceDir(workspaceId), "proposals"),
    workspaceHandoffArtifactsDir: (workspaceId) =>
      path.join(workspaceDir(workspaceId), "handoff-artifacts"),
  };
}

/** daily 文件名合法性（`YYYY-MM-DD`，Asia/Singapore 视角，§6.5）。 */
const DAILY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDailyDate(date: string): boolean {
  return DAILY_DATE_PATTERN.test(date);
}
