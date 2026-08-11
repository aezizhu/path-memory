/**
 * MemoryBackendPort（02-架构方案 ADR-10／§9／03-完整开发计划 Phase 2）。
 *
 * 核心服务读写记忆存储的抽象；本仓 storage/ 提供文件系统实现，
 * 未来宿主／后端复用同一 Registry、Master、Workspace 和 Handoff schema。
 *
 * 写契约（§9.2）：
 * - 全部写入走 CAS：携带 base revision，revision 不匹配即失败；
 * - 原子替换协议（temp + fsync + rename + 父目录 fsync + 回读校验）；
 * - fsync 不可用时不得静默降级，返回 `durability: "reduced"`；
 * - 读取失败绝不当作空记忆（§6.6），以 degraded 结果显式区分。
 */
import type { Revision, WorkspaceId } from "../domain/ids.js";
import type { MasterMemory } from "../domain/master-memory.js";
import type { WorkspaceMemory } from "../domain/workspace-memory.js";
import type { MemoryProposal } from "../domain/memory-proposal.js";
import type { MemoryLayer } from "../domain/memory-proposal.js";
import type { HandoffEnvelope } from "../domain/handoff.js";
import type { WorkspaceIdentity } from "../domain/workspace-identity.js";

/** 读取结果：ok 或显式 degraded（不得折叠成"空记忆"）。 */
export type BackendReadResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly degraded: true; readonly error: string };

/** CAS 写请求。 */
export interface BackendWriteRequest {
  readonly layer: MemoryLayer;
  /** workspace 层写入必填；master 层为 null。 */
  readonly workspaceId: WorkspaceId | null;
  readonly targetFile: string;
  readonly content: string;
  /** CAS 基准：与当前 revision 不匹配时写入必须失败。 */
  readonly baseRevision: Revision;
}

export interface BackendWriteResult {
  readonly ok: boolean;
  /** 写后新 revision（失败时为当前实际 revision，供重试）。 */
  readonly revision: Revision;
  /** 写后回读校验是否通过（§6.9 工具返回要求）。 */
  readonly readBackVerified: boolean;
  readonly durability: "full" | "reduced";
  readonly error: string | null;
}

export interface MemoryBackendPort {
  loadMaster(): Promise<BackendReadResult<MasterMemory>>;
  loadWorkspace(id: WorkspaceId): Promise<BackendReadResult<WorkspaceMemory>>;
  /** Registry 快照（id → 条目）。 */
  listWorkspaces(): Promise<
    BackendReadResult<ReadonlyMap<WorkspaceId, WorkspaceIdentity>>
  >;
  write(request: BackendWriteRequest): Promise<BackendWriteResult>;
  /** proposals/ 读写（proposal 本身的持久化不属确认流程，允许模型侧创建）。 */
  saveProposal(proposal: MemoryProposal): Promise<BackendWriteResult>;
  loadProposal(
    workspaceId: WorkspaceId,
    proposalId: string,
  ): Promise<BackendReadResult<MemoryProposal>>;
  /** handoff envelope 持久化（status 为唯一权威，目录仅派生索引，§10.2）。 */
  saveHandoff(envelope: HandoffEnvelope): Promise<BackendWriteResult>;
  loadHandoff(handoffId: string): Promise<BackendReadResult<HandoffEnvelope>>;
}
