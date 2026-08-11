/**
 * ConfirmationPort（02-架构方案 §6.8／§6.10）。
 *
 * 高危操作（写 Master、删除／覆盖、forget、restore、export、执行 handoff、
 * 签发 writeGrant）必须经本接口取得用户确认。
 *
 * fail-closed 契约（Phase 5 以"四模式 × 高危操作"矩阵 contract test 判定）：
 * - 无交互 UI（print／json／handoff-child）时不得返回 approved——
 *   实现必须返回 denied(reason="non-interactive")或将请求转为 proposal；
 * - 拒绝是安全默认值：任何异常路径按 denied 处理，绝不静默视为同意。
 */

/** 需确认的高危操作封闭枚举（§6.8 政策表）。 */
export type ConfirmableAction =
  | "write-master"
  | "overwrite"
  | "delete"
  | "forget-workspace"
  | "restore"
  | "export"
  | "promote"
  | "accept-handoff"
  | "grant-handoff-write"
  | "approve-reference-escape"
  | "scanner-override"
  | "rebind";

export interface ConfirmationRequest {
  readonly action: ConfirmableAction;
  /** 一句话标题（确认 UI 首行）。 */
  readonly title: string;
  /** 展示给用户的影响范围说明。 */
  readonly detail: string;
  /** 有 diff 可展示时必须携带（promote／forget 强制，§6.10）。 */
  readonly diff: string | null;
}

export type ConfirmationDecision =
  | { readonly outcome: "approved" }
  | { readonly outcome: "denied"; readonly reason: string }
  /** 非交互模式的替代路径：转为待审 proposal（§6.8）。 */
  | { readonly outcome: "proposal-created"; readonly proposalId: string };

export interface ConfirmationPort {
  confirm(request: ConfirmationRequest): Promise<ConfirmationDecision>;
}
