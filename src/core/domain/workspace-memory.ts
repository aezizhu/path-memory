/**
 * Workspace（工作区层）记忆模型（02-架构方案 §5.1／§6.5）。
 *
 * 每个 workspace 只保存相对 Master 的增量；daily 不自动全量注入。
 */
import type { IdentityRevision, Revision, WorkspaceId } from "./ids.js";
import type { ManagedFileSnapshot } from "./master-memory.js";
import type { WorkspaceState } from "./workspace-identity.js";

/** workspace 固定内容文件名。 */
export const WORKSPACE_FILES = ["IDENTITY.md", "MEMORY.md", "DECISIONS.md"] as const;

export type WorkspaceFileName = (typeof WORKSPACE_FILES)[number];

/**
 * workspaces/<uuid>/workspace.json（§6.5）：元数据、revision、
 * identityRevision（仅公开投影字段变更时递增，§6.3）、hash、公开描述和状态。
 */
export interface WorkspaceMeta {
  readonly schemaVersion: number;
  readonly workspaceId: WorkspaceId;
  readonly revision: Revision;
  readonly identityRevision: IdentityRevision;
  /** 文件名 → `sha256:...`（含 workspace.json 覆盖的内容文件）。 */
  readonly hashes: Readonly<Record<WorkspaceFileName, string>>;
  /**
   * 文件名 → mtime（epoch ms）：外部编辑检测的比对维度之一
   *（§9.4 第 2 条：每次加载与 CAS 写前比对 mtime＋hash）。
   * 旧 schema 无此字段时视为未知——按崩溃恢复而非外部编辑分类。
   */
  readonly mtimes?: Readonly<Partial<Record<WorkspaceFileName, number>>>;
  /** 公开投影字段（权威在本层，Registry 为派生投影，§6.3）。 */
  readonly agentName: string;
  readonly displayName: string;
  readonly publicRole: string;
  readonly state: WorkspaceState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** daily/ 单日文件引用（按需检索，不全量注入，§6.6／§6.7）。 */
export interface DailyEntryRef {
  /** `YYYY-MM-DD`（Asia/Singapore）。 */
  readonly date: string;
  readonly relativePath: string;
}

/** 工作区聚合读取结果。 */
export interface WorkspaceMemory {
  readonly workspaceId: WorkspaceId;
  readonly meta: WorkspaceMeta;
  /** 该 Agent 名称、角色、职责和表达增量。 */
  readonly identity: ManagedFileSnapshot;
  /** 项目长期事实和经验。 */
  readonly memory: ManagedFileSnapshot;
  /** 带日期、理由、状态和来源的决定。 */
  readonly decisions: ManagedFileSnapshot;
  /** daily 过程文件索引（内容按需加载）。 */
  readonly daily: readonly DailyEntryRef[];
  /** proposals/ 下待审提案 ID 列表（内容经 MemoryProposal 读取）。 */
  readonly proposalIds: readonly string[];
}
