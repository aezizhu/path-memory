/**
 * 领域基础标识与修订号类型（02-架构方案 §6.3／§9／ADR-03）。
 *
 * - WorkspaceId：UUID 存储主键，永不使用 basename／路径作身份主键。
 * - Revision：单调递增整数，配合 CAS（compare-and-swap）写协议使用。
 * - IdentityRevision：workspace.json 中独立于内容 revision 的计数器，
 *   仅在公开投影字段（agentName、displayName、publicRole、state）实际
 *   变更时递增；普通 MEMORY.md／DECISIONS.md 写入不影响它（§6.3）。
 *   Registry 端 sourceRevision 记录投影时的 identityRevision，
 *   两者失配即触发 §9.4 第 4 条 projection-repair。
 */

/** 品牌化 UUID 字符串，防止与普通 string 混用。 */
export type WorkspaceId = string & { readonly __brand: "WorkspaceId" };

/** 单调递增修订号（内容层）。 */
export type Revision = number;

/**
 * 公开投影字段专用修订号（§6.3 两步投影协议）。
 * 语义约束（由 store 层执法，类型层仅表达意图）：
 * - 仅公开投影字段实际变更时 +1；
 * - 崩溃重建时若值丢失，取 max(备份值, Registry sourceRevision) + 1，
 *   禁止归零（§9.4 第 1 条）。
 */
export type IdentityRevision = number;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 校验并收窄为 WorkspaceId；非 UUID 输入返回 null，不抛异常。 */
export function asWorkspaceId(value: string): WorkspaceId | null {
  return UUID_PATTERN.test(value) ? (value as WorkspaceId) : null;
}

/** 修订号合法性：非负整数。 */
export function isValidRevision(value: unknown): value is Revision {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
