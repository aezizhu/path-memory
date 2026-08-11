/**
 * Handoff 创建服务（02-架构方案 §10.2／§10.5，03-完整开发计划 Phase 7
 * 工作项 2／8／9）。
 *
 * 防失控（§10.5）：
 * - 祖先链循环判定先于深度判定：`toWorkspaceId` 已出现在祖先链（含来源）
 *   即拒绝 `cycle-detected`——循环检测缺失不得被深度上限掩盖；
 * - 深度上限：新 handoff `depth ≥ maxDepth` 拒绝 `depth-exceeded`
 *  （默认 maxDepth=1：顶层 depth 0 放行，嵌套 depth 1 拒绝）；
 * - `idempotencyKey = sha256(from + to + parentId + 规范化 task)`，
 *   store 层在可配置时间窗内去重；
 * - 子进程／非交互创建一律落 pending，执行必须由用户确认触发（§10.6）。
 */
import crypto from "node:crypto";
import { randomUUID } from "node:crypto";
import { nowSingaporeIso } from "../storage/registry/atomic-file.js";
import type { WorkspaceId } from "../core/domain/ids.js";
import { HANDOFF_SCHEMA_VERSION } from "../core/domain/handoff.js";
import type { HandoffEnvelope } from "../core/domain/handoff.js";
import type { HandoffStore } from "./handoff-store.js";
import type { CollaborationConfig } from "./collab-config.js";
import { checkReferences } from "./data-boundary.js";
import type { HandoffBoundary } from "./data-boundary.js";

/** 拒绝原因码（封闭枚举；循环与深度必须可区分，§10.5）。 */
export type HandoffCreateRejectionCode =
  | "collab-disabled"
  | "invalid-params"
  | "target-unknown"
  | "cycle-detected"
  | "depth-exceeded"
  | "reference-forbidden"
  | "reference-escape-denied"
  | "max-tasks-exceeded";

export interface HandoffCreateRejection {
  readonly code: HandoffCreateRejectionCode;
  readonly message: string;
}

export interface HandoffDraft {
  readonly fromWorkspaceId: WorkspaceId;
  readonly toWorkspaceId: WorkspaceId;
  readonly task: string;
  readonly context: string;
  readonly references: readonly string[];
  readonly successCriteria: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly timeoutMs?: number;
  /** 嵌套委派：父 handoff ID（子进程从 PI_WSM_HANDOFF_ID 继承）。 */
  readonly parentId: string | null;
  /** 本 handoff 深度（顶层 0；子进程内创建＝父 depth+1，§10.5）。 */
  readonly depth: number;
}

export interface HandoffCreateDeps {
  readonly store: HandoffStore;
  readonly config: CollaborationConfig;
  /** 目标 workspace 是否已注册且可作为目标（预检细节归 broker）。 */
  readonly targetExists: (workspaceId: WorkspaceId) => boolean;
  /** references 校验边界（目标 root／storageRoot／agent-home）。 */
  readonly boundary: HandoffBoundary | null;
  /**
   * 越界 reference 的逐条批准回调（交互命令面注入；工具面／非交互
   * 缺省 undefined＝一律拒绝，fail closed）。
   */
  readonly approveEscape?: (reference: string, canonical: string) => Promise<boolean>;
  readonly clock?: () => number;
}

export type HandoffCreateOutcome =
  | { readonly ok: true; readonly envelope: HandoffEnvelope; readonly deduplicated: boolean }
  | { readonly ok: false; readonly rejection: HandoffCreateRejection };

/** 任务文本规范化（idempotencyKey 输入；空白折叠，语义等价视为同一任务）。 */
export function normalizeTask(task: string): string {
  return task.trim().replace(/\s+/g, " ");
}

/** `sha256:...` idempotencyKey（§10.5 公式：from + to + parentId + 规范化 task）。 */
export function computeIdempotencyKey(
  fromWorkspaceId: string,
  toWorkspaceId: string,
  parentId: string | null,
  task: string,
): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${fromWorkspaceId}\n${toWorkspaceId}\n${parentId ?? ""}\n${normalizeTask(task)}`)
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * 祖先链回溯（§10.5）：沿 parentId 收集所有祖先 envelope 的 from／to
 * workspace 集合（含来源自身）。链长设上限防御损坏数据成环。
 */
export function collectAncestorWorkspaces(
  store: HandoffStore,
  fromWorkspaceId: string,
  parentId: string | null,
): Set<string> {
  const chain = new Set<string>([fromWorkspaceId]);
  let cursor = parentId;
  let hops = 0;
  while (cursor !== null && hops < 64) {
    const ancestor = store.tryRead(cursor);
    if (!ancestor) break;
    chain.add(ancestor.fromWorkspaceId);
    chain.add(ancestor.toWorkspaceId);
    cursor = ancestor.parentId;
    hops++;
  }
  return chain;
}

function reject(code: HandoffCreateRejectionCode, message: string): HandoffCreateOutcome {
  return { ok: false, rejection: { code, message } };
}

/**
 * 创建 handoff（一律落 pending；accepted 仅能由用户确认触发，§10.6）。
 * 校验顺序：参数 → 目标存在 → 循环（祖先链）→ 深度 → references → 去重落盘。
 */
export async function createHandoff(
  draft: HandoffDraft,
  deps: HandoffCreateDeps,
): Promise<HandoffCreateOutcome> {
  const config = deps.config;
  if (!config.enabled) {
    return reject("collab-disabled", "协作面已在配置中关闭（collaboration.enabled=false）");
  }
  if (normalizeTask(draft.task).length === 0) {
    return reject("invalid-params", "task 不能为空");
  }
  if (draft.successCriteria.length === 0 || draft.successCriteria.some((c) => c.trim().length === 0)) {
    return reject("invalid-params", "successCriteria 至少一条且不能为空（任务结果必须绑定 success criteria）");
  }
  if (!Number.isInteger(draft.depth) || draft.depth < 0) {
    return reject("invalid-params", "depth 必须为非负整数");
  }
  if (!deps.targetExists(draft.toWorkspaceId)) {
    return reject("target-unknown", `目标 workspace 未注册：${draft.toWorkspaceId}`);
  }

  // ── 循环判定（先于深度判定；§10.5 祖先链回溯，含 A→A 自环） ──────────
  const ancestors = collectAncestorWorkspaces(deps.store, draft.fromWorkspaceId, draft.parentId);
  if (ancestors.has(draft.toWorkspaceId)) {
    return reject(
      "cycle-detected",
      `循环／祖先链命中：toWorkspaceId ${draft.toWorkspaceId} 已出现在委派祖先链（§10.5 拒绝）`,
    );
  }

  // ── 深度上限（默认 maxDepth=1：depth≥1 的嵌套委派拒绝） ─────────────
  if (draft.depth >= config.maxDepth) {
    return reject(
      "depth-exceeded",
      `深度超限：depth ${draft.depth} ≥ maxDepth ${config.maxDepth}（§10.5）`,
    );
  }

  // ── references 校验（§10.3 第 2 层：realpath＋目标 root 约束） ────────
  const references: string[] = [];
  if (draft.references.length > 0) {
    if (!deps.boundary) {
      return reject("invalid-params", "references 需要目标 workspace 边界信息（boundary 缺失）");
    }
    for (const check of checkReferences(deps.boundary, draft.references)) {
      if (check.kind === "forbidden") {
        return reject("reference-forbidden", `${check.reason}：${check.reference}`);
      }
      if (check.kind === "escape") {
        const approved = deps.approveEscape
          ? await deps.approveEscape(check.reference, check.canonical)
          : false;
        if (!approved) {
          return reject(
            "reference-escape-denied",
            `reference 越出目标 workspace root 且未获用户逐条批准：${check.reference}`,
          );
        }
      }
      references.push(check.canonical);
    }
  }

  const clock = deps.clock ?? Date.now;
  const envelope: HandoffEnvelope = {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    handoffId: randomUUID(),
    parentId: draft.parentId,
    depth: draft.depth,
    idempotencyKey: computeIdempotencyKey(
      draft.fromWorkspaceId,
      draft.toWorkspaceId,
      draft.parentId,
      draft.task,
    ),
    fromWorkspaceId: draft.fromWorkspaceId,
    toWorkspaceId: draft.toWorkspaceId,
    createdAt: nowSingaporeIso(clock()),
    task: draft.task,
    context: draft.context,
    references,
    successCriteria: [...draft.successCriteria],
    allowedTools: [...(draft.allowedTools ?? config.defaultTools)],
    writeGrant: null,
    reportBack: { format: "summary", mustInclude: ["successCriteria 逐条判定", "证据引用"] },
    privacy: "private",
    timeoutMs: draft.timeoutMs ?? config.timeoutMs,
    executor: null,
    status: "pending",
    statusReason: null,
    result: null,
  };
  const created = deps.store.create(envelope);
  return { ok: true, envelope: created.envelope, deduplicated: created.deduplicated };
}
