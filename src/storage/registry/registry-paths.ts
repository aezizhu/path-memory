/**
 * 中央存储物理布局（02-架构方案 §5.1）中与 Registry 相关的路径推导。
 *
 * storageRoot 由调用方注入（生产默认 `~/.pi/agent/workspace-memory/`，
 * 测试一律指向沙箱临时目录，绝不触真实 `~/.pi/agent`）。
 */
import path from "node:path";

export interface RegistryLayout {
  readonly storageRoot: string;
  readonly registryDir: string;
  /** `registry/workspaces.json`（唯一真相源）。 */
  readonly workspacesJsonPath: string;
  /** `registry/public-agents.json`（只读投影，可随时重建）。 */
  readonly publicAgentsJsonPath: string;
  /** `index/locks.sqlite`（AtomicLockCoordinator 专用锁库，§9.1）。 */
  readonly locksDbPath: string;
  /** `audit/`（YYYY-MM.jsonl 分片）。 */
  readonly auditDir: string;
  /** `workspaces/`。 */
  readonly workspacesDir: string;
  workspaceDir(workspaceId: string): string;
  workspaceMetaPath(workspaceId: string): string;
}

export function registryLayout(storageRoot: string): RegistryLayout {
  const root = path.resolve(storageRoot);
  const workspacesDir = path.join(root, "workspaces");
  return {
    storageRoot: root,
    registryDir: path.join(root, "registry"),
    workspacesJsonPath: path.join(root, "registry", "workspaces.json"),
    publicAgentsJsonPath: path.join(root, "registry", "public-agents.json"),
    locksDbPath: path.join(root, "index", "locks.sqlite"),
    auditDir: path.join(root, "audit"),
    workspacesDir,
    workspaceDir: (workspaceId: string) => path.join(workspacesDir, workspaceId),
    workspaceMetaPath: (workspaceId: string) =>
      path.join(workspacesDir, workspaceId, "workspace.json"),
  };
}

/** Registry 全局锁 key（锁粒度见 §9.1）。 */
export const REGISTRY_LOCK_KEY = "registry";

/** 单 workspace 锁 key。 */
export function workspaceLockKey(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}
