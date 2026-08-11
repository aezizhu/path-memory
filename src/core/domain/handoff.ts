/**
 * Handoff Envelope（02-架构方案 §10.2 v1.7 schema，字段一一对应）。
 *
 * `status` 字段是状态的唯一权威；pending/／running/／terminal/ 目录仅为
 * 派生索引（§10.2）。状态机与触发者见 §10.6。
 */
import type { WorkspaceId } from "./ids.js";

export const HANDOFF_SCHEMA_VERSION = 1;

/** §10.6 状态机的六个状态。 */
export type HandoffStatus =
  | "pending"
  | "accepted"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

/** 终态状态集合（terminal/ 目录派生索引对应）。 */
export const HANDOFF_TERMINAL_STATUSES: readonly HandoffStatus[] = [
  "completed",
  "failed",
  "cancelled",
];

/**
 * statusReason 封闭枚举（§10.5／§10.6）。
 * - `cycle-detected`：祖先链命中（必须与深度超限 `depth-exceeded` 区分，
 *   循环用例在 maxDepth≥2 配置下断言此原因码）。
 */
export type HandoffStatusReason =
  | "target-unavailable"
  | "spawn-error"
  | "timeout"
  | "orphaned"
  | "workspace-mismatch"
  | "report-invalid"
  | "user-abort"
  | "expired"
  | "cycle-detected"
  | "depth-exceeded"
  | "error";

/** accepted→running 时写入的执行者信息（§10.2）。 */
export interface HandoffExecutor {
  readonly pid: number;
  readonly host: string;
  readonly startedAt: string;
  /** 孤儿回收判定基准：过期且 owner 不存活 → failed(orphaned)（§10.5）。 */
  readonly leaseExpiresAt: string;
}

/**
 * 用户交互确认后签发的一次性写授权（§10.2／§10.3）：
 * 绑定 handoffId、带 TTL，仅解锁 envelope 声明的写工具；Master 始终不可写。
 */
export interface HandoffWriteGrant {
  readonly grantId: string;
  readonly handoffId: string;
  /** 解锁的写工具名（envelope.allowedTools 的子集）。 */
  readonly tools: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
}

/** result 回传契约声明（§10.2 reportBack）。 */
export interface HandoffReportBack {
  readonly format: "summary";
  readonly mustInclude: readonly string[];
}

/** successCriteria 逐条判定行。 */
export interface HandoffCriterionVerdict {
  readonly criterion: string;
  readonly met: boolean;
  /** 证据引用：文件＋行号或 artifact 路径（§10.2 result 固定 schema）。 */
  readonly evidence: string;
}

/** token usage 统计（来自子进程 NDJSON usage 事件）。 */
export interface HandoffUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * 终态 result 固定 schema（§10.2）：结论摘要、successCriteria 逐条判定、
 * 证据引用、exitCode、usage、完成时间。原始 NDJSON 仅存目标 workspace
 * 私有诊断附件（handoff-artifacts/），不进入 result。
 */
export interface HandoffResult {
  readonly summary: string;
  readonly verdicts: readonly HandoffCriterionVerdict[];
  readonly exitCode: number | null;
  readonly usage: HandoffUsage | null;
  readonly completedAt: string;
}

/** §10.2 v1.7 envelope 本体。 */
export interface HandoffEnvelope {
  readonly schemaVersion: number;
  readonly handoffId: string;
  /** 嵌套委派的父 handoff；顶层为 null（§10.5 祖先链回溯依据）。 */
  readonly parentId: string | null;
  readonly depth: number;
  /** `sha256:...` = sha256(from + to + parentId + 规范化 task)，时间窗去重（§10.5）。 */
  readonly idempotencyKey: string;
  readonly fromWorkspaceId: WorkspaceId;
  readonly toWorkspaceId: WorkspaceId;
  readonly createdAt: string;
  readonly task: string;
  /** 最小必要摘要。 */
  readonly context: string;
  /** 经 broker realpath 校验、位于目标 workspace root 内的路径（§10.3 第 2 层）。 */
  readonly references: readonly string[];
  readonly successCriteria: readonly string[];
  /** 默认只读工具集（§10.3）。 */
  readonly allowedTools: readonly string[];
  readonly writeGrant: HandoffWriteGrant | null;
  readonly reportBack: HandoffReportBack;
  readonly privacy: "private";
  readonly timeoutMs: number;
  readonly executor: HandoffExecutor | null;
  readonly status: HandoffStatus;
  readonly statusReason: HandoffStatusReason | null;
  readonly result: HandoffResult | null;
}

export function isHandoffTerminal(status: HandoffStatus): boolean {
  return HANDOFF_TERMINAL_STATUSES.includes(status);
}

/**
 * §10.6 合法状态转换表（触发主体校验由 broker／policy 层执法，
 * 此处仅表达图结构，供状态机与恢复扫描共用）。
 */
const LEGAL_TRANSITIONS: Readonly<Record<HandoffStatus, readonly HandoffStatus[]>> = {
  pending: ["accepted", "cancelled"],
  accepted: ["running", "failed", "cancelled"],
  running: ["completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export function isLegalHandoffTransition(
  from: HandoffStatus,
  to: HandoffStatus,
): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}
