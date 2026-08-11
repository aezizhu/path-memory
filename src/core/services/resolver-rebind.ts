/**
 * `/memory-rebind` 核心逻辑（02-架构方案 §6.2 第 8 步／§6.10，03 Phase 3 工作项 8）。
 *
 * 两段式：
 * 1. dry-run：`planRebind` 产出完整变更描述（RebindPlan），零写入；
 * 2. confirm：经 ConfirmationPort 批准后，由 storage 层在 Registry 锁内
 *    以 `applyRebindToDocument` 应用（CAS：baseRegistryRevision 失配即拒绝）。
 *
 * fail-closed：确认被拒（含非交互模式 denied）时不产生任何写入。
 */
import type { WorkspaceId } from "../domain/ids.js";
import type {
  RebindPlan,
  RegistryDocument,
} from "../domain/registry-types.js";
import type { WorkspaceIdentity } from "../domain/workspace-identity.js";
import type {
  ConfirmationPort,
  ConfirmationDecision,
} from "../ports/confirmation-port.js";
import type { ResolverEnv } from "../domain/registry-types.js";

/** dry-run 失败原因（不抛异常，调用方原样呈现给用户）。 */
export type RebindPlanError =
  | { readonly ok: false; readonly reason: "workspace-not-found" }
  | { readonly ok: false; readonly reason: "target-path-missing" }
  | { readonly ok: false; readonly reason: "target-path-already-bound"; readonly boundTo: WorkspaceId };

export type RebindPlanResult = { readonly ok: true; readonly plan: RebindPlan } | RebindPlanError;

/**
 * dry-run：校验目标并生成变更描述。
 *
 * - 目标路径必须实际存在（rebind 是"确认目录已移动到新位置"，不是预约）；
 * - 新路径已绑定其他 workspace 时拒绝（合并须走显式迁移，不在 rebind 范围）。
 */
export function planRebind(
  doc: RegistryDocument,
  workspaceId: WorkspaceId,
  newPath: string,
  env: ResolverEnv,
): RebindPlanResult {
  const identity = doc.workspaces[workspaceId];
  if (!identity) return { ok: false, reason: "workspace-not-found" };
  if (!env.pathExists(newPath)) return { ok: false, reason: "target-path-missing" };
  const toPath = env.canonicalize(newPath);
  for (const [otherId, other] of Object.entries(doc.workspaces)) {
    if (otherId !== workspaceId && other.canonicalPath === toPath) {
      return { ok: false, reason: "target-path-already-bound", boundTo: otherId as WorkspaceId };
    }
  }
  const aliasesAfter = [...new Set([...identity.aliases, identity.canonicalPath])].filter(
    (alias) => alias !== toPath,
  );
  return {
    ok: true,
    plan: {
      workspaceId,
      fromPath: identity.canonicalPath,
      toPath,
      aliasesAfter,
      baseRegistryRevision: doc.revision,
    },
  };
}

/** confirm 阶段的用户确认请求（§6.10：确认 UI 必须呈现完整影响范围）。 */
export function rebindConfirmationRequest(plan: RebindPlan): {
  action: "rebind";
  title: string;
  detail: string;
  diff: string;
} {
  return {
    action: "rebind",
    title: `将 workspace ${plan.workspaceId} 重绑定到新路径`,
    detail:
      `canonical path 将由\n  ${plan.fromPath}\n改为\n  ${plan.toPath}\n` +
      `旧路径转入 aliases；私有记忆不移动、不复制。`,
    diff:
      `- canonicalPath: ${plan.fromPath}\n+ canonicalPath: ${plan.toPath}\n` +
      `+ aliases: ${plan.aliasesAfter.join(", ")}`,
  };
}

/** 请求确认；无 ConfirmationPort（非交互调用方未接线）按 denied 处理。 */
export async function confirmRebind(
  plan: RebindPlan,
  confirmation: ConfirmationPort | null,
): Promise<ConfirmationDecision> {
  if (!confirmation) return { outcome: "denied", reason: "non-interactive" };
  try {
    return await confirmation.confirm(rebindConfirmationRequest(plan));
  } catch {
    // 拒绝是安全默认值：任何异常路径按 denied 处理（ConfirmationPort 契约）。
    return { outcome: "denied", reason: "confirmation-error" };
  }
}

/** 应用失败原因（CAS／并发漂移；调用方可重新 dry-run）。 */
export type RebindApplyError =
  | { readonly ok: false; readonly reason: "revision-mismatch"; readonly currentRevision: number }
  | { readonly ok: false; readonly reason: "workspace-not-found" }
  | { readonly ok: false; readonly reason: "canonical-path-changed"; readonly currentPath: string };

export type RebindApplyResult =
  | { readonly ok: true; readonly document: RegistryDocument }
  | RebindApplyError;

/**
 * 纯函数应用（storage 层在 Registry 锁内调用）：
 * revision CAS ＋ 条目现状复核，返回新文档（revision 由保存方 +1）。
 */
export function applyRebindToDocument(
  doc: RegistryDocument,
  plan: RebindPlan,
  updates: { fsIdentity: WorkspaceIdentity["fsIdentity"]; lastSeenAt: string },
): RebindApplyResult {
  if (doc.revision !== plan.baseRegistryRevision) {
    return { ok: false, reason: "revision-mismatch", currentRevision: doc.revision };
  }
  const identity = doc.workspaces[plan.workspaceId];
  if (!identity) return { ok: false, reason: "workspace-not-found" };
  if (identity.canonicalPath !== plan.fromPath) {
    return { ok: false, reason: "canonical-path-changed", currentPath: identity.canonicalPath };
  }
  const next: WorkspaceIdentity = {
    ...identity,
    canonicalPath: plan.toPath,
    aliases: plan.aliasesAfter,
    fsIdentity: updates.fsIdentity,
    lastSeenAt: updates.lastSeenAt,
  };
  return {
    ok: true,
    document: {
      ...doc,
      workspaces: { ...doc.workspaces, [plan.workspaceId]: next },
    },
  };
}
