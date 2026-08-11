/**
 * Workspace 稳定身份（02-架构方案 §6.2／§6.3 `workspaces.json` 概念 schema）。
 *
 * Registry 条目：path ↔ UUID 映射与公开 Agent 目录的唯一真相源
 * （public-agents.json 只是其只读投影）。Registry 不保存完整私有记忆。
 */
import type { IdentityRevision } from "./ids.js";

/** 文件系统身份（同卷 rename／move 侦测用）。 */
export interface FsIdentity {
  readonly device: number;
  readonly inode: number;
}

/** 可选 Git 身份（root＋remote 摘要；不得单独作为自动复用依据，§6.2）。 */
export interface GitIdentity {
  readonly root: string;
  /** `sha256:...` 格式的 remote 集合摘要。 */
  readonly remoteHash: string;
}

/** workspace 生命周期状态（公开投影字段之一）。 */
export type WorkspaceState = "active" | "archived" | "missing";

/**
 * Registry 中单个 workspace 条目（§6.3 schema 的 `workspaces.<uuid>` 值）。
 * 公开投影字段 = agentName／displayName／publicRole／state（FR-12）；
 * canonicalPath 与 aliases 不进入公开投影，仅本机用户命令可见。
 */
export interface WorkspaceIdentity {
  /** realpath＋大小写＋尾斜杠规范化后的当前路径。 */
  readonly canonicalPath: string;
  /** 历史路径别名（rename／move 后保留）。 */
  readonly aliases: readonly string[];
  readonly fsIdentity: FsIdentity | null;
  readonly gitIdentity: GitIdentity | null;
  /** 公开 Agent 名称；权威在 workspace 层，此处为派生投影（§6.3）。 */
  readonly agentName: string;
  /** 投影时来源 workspace.json 的 identityRevision（projection-repair 校验基准）。 */
  readonly sourceRevision: IdentityRevision;
  readonly displayName: string;
  /** 公开职责（含公开能力描述）。 */
  readonly publicRole: string;
  /** ISO 8601（操作者可见格式统一 Asia/Singapore）。 */
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly state: WorkspaceState;
}

/** §10.1／FR-12 定义的跨 Agent 公开 profile（public-agents.json 投影行）。 */
export interface PublicAgentProfile {
  readonly workspaceId: string;
  readonly agentName: string;
  readonly displayName: string;
  readonly publicRole: string;
  readonly state: WorkspaceState;
  readonly createdAt: string;
  readonly lastSeenAt: string;
}

/** 从 Registry 条目计算公开投影（纯函数，供两步投影协议第二步使用）。 */
export function toPublicAgentProfile(
  workspaceId: string,
  identity: WorkspaceIdentity,
): PublicAgentProfile {
  return {
    workspaceId,
    agentName: identity.agentName,
    displayName: identity.displayName,
    publicRole: identity.publicRole,
    state: identity.state,
    createdAt: identity.createdAt,
    lastSeenAt: identity.lastSeenAt,
  };
}
