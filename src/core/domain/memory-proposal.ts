/**
 * 记忆提案（02-架构方案 §6.8 Policy Engine／01-需求文档 FR 提案流）。
 *
 * 政策核心：模型自主调用不无条件写入长期记忆——除封闭枚举的受信系统
 * 事件外，写 Master／覆盖／删除都先落 proposal，经 diff＋用户确认执行。
 * 工具写入必须携带 reason、source、evidenceStatus（§6.8）。
 */
import type { Revision, WorkspaceId } from "./ids.js";

/** 提案种类（§6.8 政策表）。 */
export type ProposalKind =
  /** workspace → master 提升。 */
  | "promote"
  /** 写当前 workspace 长期文件（MEMORY.md／DECISIONS.md）。 */
  | "write"
  /** Master 条目删除：仅能经 proposal＋diff＋确认执行。 */
  | "forget-master"
  /** 模糊路径重绑定（§6.2：模糊匹配只产生 rebind proposal，不自动合并）。 */
  | "rebind"
  /** 冲突解决（§6.5 proposals/ 的待冲突解决项目）。 */
  | "conflict-resolution";

/** 提案来源（写入政策据此分级）。 */
export type ProposalSource =
  | "user"
  | "model"
  | "importer"
  | "handoff-result"
  | "system-recovery";

/** 证据状态（Phase 5 工作项 6：来源、confidence、evidence status）。 */
export type EvidenceStatus = "verified" | "unverified" | "user-asserted";

export type ProposalStatus = "pending" | "approved" | "rejected" | "expired";

/** 提案目标层。 */
export type MemoryLayer = "master" | "workspace";

/** 提案正文的目标定位与 diff（promote／forget 必须可展示 diff）。 */
export interface ProposalChange {
  readonly targetLayer: MemoryLayer;
  /** 目标文件名（如 `MEMORY.md`）。 */
  readonly targetFile: string;
  /** 应用提案所要求的 base revision（CAS 基准，防覆盖他人写入）。 */
  readonly baseRevision: Revision;
  /** 建议写入的内容片段（模型生成、未验证，注入时须 fence 标注）。 */
  readonly proposedContent: string;
  /** 面向确认 UI 的统一 diff 文本（可延迟到确认时生成，允许 null）。 */
  readonly diff: string | null;
}

export interface MemoryProposal {
  readonly schemaVersion: number;
  readonly proposalId: string;
  readonly workspaceId: WorkspaceId;
  readonly kind: ProposalKind;
  /** 一句话摘要，供 /memory-inbox 列表展示。 */
  readonly title: string;
  readonly change: ProposalChange;
  /** 为什么要持久化（工具强制参数，§6.8）。 */
  readonly reason: string;
  readonly source: ProposalSource;
  readonly evidenceStatus: EvidenceStatus;
  /** 0–1 置信度；用户直接指示记为 1。 */
  readonly confidence: number;
  readonly createdAt: string;
  readonly status: ProposalStatus;
  /** 终态信息；pending 时为 null。 */
  readonly decidedAt: string | null;
  /** 确认主体（仅用户可批准；系统过期为 "system"）。 */
  readonly decidedBy: "user" | "system" | null;
}

/** 终态判定。 */
export function isProposalTerminal(status: ProposalStatus): boolean {
  return status !== "pending";
}
