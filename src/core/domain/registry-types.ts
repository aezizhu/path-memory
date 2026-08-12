/**
 * Registry／Resolver 共享类型（02-架构方案 §6.2／§6.3，03-完整开发计划 Phase 3）。
 *
 * - `RegistryDocument`：`registry/workspaces.json` 的内存形态，revision 配合
 *   CAS 写协议（§9.2）；path ↔ UUID 映射与公开 Agent 目录的唯一真相源。
 * - `ResolvedWorkspace`：resolver 输出（§6.2 建议数据结构）。
 * - `RebindProposal`：模糊匹配只产生 rebind proposal，不自动合并（§6.2 第 8 步）。
 * - `ResolverEnv`：resolver 对文件系统／Git 的探测接口；核心层保持
 *   host-neutral（AC-19），具体实现在 storage/registry/ 内。
 */
import type { Revision, WorkspaceId } from "./ids.js";
import type {
  FsIdentity,
  PublicAgentProfile,
  WorkspaceIdentity,
} from "./workspace-identity.js";

/** `registry/workspaces.json` 顶层 schema（§6.3 概念 schema）。 */
export interface RegistryDocument {
  readonly schemaVersion: number;
  /** 单调递增；每次写事务 +1，CAS 基准。 */
  readonly revision: Revision;
  /** UUID → 条目；绝不以 basename／路径作主键（ADR-03）。 */
  readonly workspaces: Readonly<Record<string, WorkspaceIdentity>>;
}

/** `registry/public-agents.json` 顶层 schema（workspaces.json 的只读投影）。 */
export interface PublicAgentsDocument {
  readonly schemaVersion: number;
  /** 与生成时的 RegistryDocument.revision 一致，供陈旧检测。 */
  readonly registryRevision: Revision;
  readonly agents: readonly PublicAgentProfile[];
}

/** 五级匹配来源（§6.2）。 */
export type WorkspaceMatchKind =
  | "exact"
  | "ancestor"
  | "fs-identity"
  | "git-root"
  | "new";

/**
 * 禁止根类别（§7.1 禁止根规则）：家目录与文件系统根永不作为工作区，
 * 也永不作为已注册祖先／rebind 候选；此类 cwd 进入仅 Master 模式。
 */
export type ForbiddenRootReason = "home-directory" | "filesystem-root";

/** rebind 候选来源：inode 匹配（同卷移动）或 git remote 摘要匹配（复制／跨卷移动）。 */
export type RebindCandidateVia = "fs-identity" | "git-remote";

export interface RebindCandidate {
  readonly workspaceId: WorkspaceId;
  /** Registry 中记录的（可能已失效的）canonical path。 */
  readonly registeredPath: string;
  /** 旧路径当前是否仍存在——存在＝疑似 copy，不存在＝疑似 move。 */
  readonly registeredPathExists: boolean;
  readonly via: RebindCandidateVia;
}

/**
 * 模糊匹配产物：解析结果仍为新 workspace（不自动合并、copy 不继承私有记忆），
 * 候选列表交由用户经 `/memory-rebind` 显式处理。
 */
export interface RebindProposal {
  /** 触发匹配的新 canonical path。 */
  readonly newPath: string;
  readonly reason: "fs-identity-moved" | "ambiguous-fs-identity" | "git-remote-match";
  readonly candidates: readonly RebindCandidate[];
}

/** resolver 输出（§6.2 建议数据结构＋rebind proposal 附加）。 */
export interface ResolvedWorkspace {
  /** 判别字段（与 NoWorkspaceResolution 组成 union；"new" 隐含注册语义，故独立）。 */
  readonly kind: "workspace";
  readonly workspaceId: WorkspaceId;
  /** 绝对 canonical 路径（fs-identity 命中时为新位置）。 */
  readonly rootPath: string;
  readonly matchedBy: WorkspaceMatchKind;
  readonly isNew: boolean;
  /**
   * fs-identity 命中（同卷 rename／move）时为 true：解析已稳定命中原 UUID，
   * 但 Registry 中的 canonicalPath 仍是旧值，需经 `/memory-rebind` 确认更新。
   */
  readonly needsRebindConfirmation: boolean;
  readonly rebindProposal: RebindProposal | null;
}

/** 纯算法层的匹配结果（UUID 生成与注册写入由 storage 层完成）。 */
export type ResolverMatch =
  | {
      readonly kind: "exact" | "ancestor" | "git-root";
      readonly workspaceId: WorkspaceId;
      readonly rootPath: string;
    }
  | {
      readonly kind: "fs-identity";
      readonly workspaceId: WorkspaceId;
      /** 新位置（canonical cwd）。 */
      readonly rootPath: string;
      /** Registry 中失效的旧 canonical path。 */
      readonly staleRegisteredPath: string;
    }
  | {
      readonly kind: "new";
      /** 候选 root：Git root 优先，否则 canonical cwd（§6.2 第 5 步）。 */
      readonly rootPath: string;
      readonly rebindProposal: RebindProposal | null;
    }
  | {
      /**
       * cwd 为禁止根（家目录／文件系统根）：本会话无工作区、仅 Master
       * 模式；调用方不得注册、不得触达任何 Registry 状态（§7.1 规则 2）。
       */
      readonly kind: "no-workspace";
      /** canonical cwd（即禁止根本身）。 */
      readonly rootPath: string;
      readonly reason: ForbiddenRootReason;
    };

/**
 * resolver 的环境探测接口。全部探测必须容错：探测失败返回 null／false，
 * 绝不抛出导致 session_start 失败。
 */
export interface ResolverEnv {
  /** realpath＋大小写＋symlink＋尾斜杠规范化；输入可为不存在路径。 */
  canonicalize(p: string): string;
  /** 用户家目录（禁止根判定用；host-neutral 注入点，测试可 fake）。 */
  homedir(): string;
  pathExists(p: string): boolean;
  /** device＋inode（同卷 rename 侦测，§6.2 第 4 步）；失败返回 null。 */
  fsIdentityOf(p: string): FsIdentity | null;
  /** 包含 p 的最近 Git root（worktree 返回 worktree 自身 root）；无则 null。 */
  gitRootOf(p: string): string | null;
  /**
   * `sha256:...` 格式的 remote 集合摘要；无 .git 或探测失败返回 null。
   * 无 remote 的仓库返回哨兵值（见 EMPTY_REMOTE_HASH），不参与复制检测。
   */
  gitRemoteHashOf(gitRoot: string): string | null;
}

/** `/memory-rebind` dry-run 产物：应用前的完整变更描述。 */
export interface RebindPlan {
  readonly workspaceId: WorkspaceId;
  /** Registry 当前记录的 canonical path（将转入 aliases）。 */
  readonly fromPath: string;
  /** 确认后写入的新 canonical path。 */
  readonly toPath: string;
  /** 应用后的 alias 列表（含旧 canonical path，去重）。 */
  readonly aliasesAfter: readonly string[];
  /** 计划生成时的 Registry revision（应用时 CAS 校验基准）。 */
  readonly baseRegistryRevision: Revision;
}
