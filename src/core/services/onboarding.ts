/**
 * FR-03 首跑引导判定（01-需求文档 v1.8 FR-03，02-架构方案 §6.6.1）。
 *
 * 纯函数 helper（host-neutral，Pi／Claude Code adapter 共用）：从层快照
 * 判定是否需要一次性、非阻塞首跑引导（渲染见 composer.ts onboarding 段）。
 *
 * 判据（FR-03）：
 * - master：`master/USER.md` 仍为初始骨架（或内容为空）→ 用户资料未设置；
 * - workspace：`publicRole` 为空 → 工作区用途未定义。判据用 `publicRole`
 *   而非 Agent 名称——后者可由目录显示名自动生成，不代表用户已定义用途。
 *
 * 任一层不可读（null）时对应条件恒为 false：degraded 状态注入 degraded
 * 段而非引导段（§6.6：读取失败不得当作空记忆）。条件消失（资料已写入／
 * publicRole 已设置）后判定自然归 false → 零注入，无需额外状态位。
 */
import type { MasterMemory } from "../domain/master-memory.js";
import type { WorkspaceMemory } from "../domain/workspace-memory.js";
import { DEFAULT_MASTER_CONTENT } from "./master-store.js";
import type { OnboardingNeed } from "./composer.js";

/**
 * `master/USER.md` 是否仍为"未设置"状态：内容为空白，或与初始化骨架
 * （master-store DEFAULT_MASTER_CONTENT）逐字一致（忽略首尾空白）。
 */
export function isMasterUserSkeleton(userContent: string): boolean {
  const trimmed = userContent.trim();
  return trimmed === "" || trimmed === DEFAULT_MASTER_CONTENT["USER.md"].trim();
}

/** workspace `publicRole` 是否为空（未定义用途）。 */
export function isWorkspaceRoleUnset(publicRole: string): boolean {
  return publicRole.trim() === "";
}

/**
 * 组合判定：由 runtime 在组装 ComposeInput 时调用，结果直接作为
 * `ComposeInput.onboarding` 传入 composeContext。
 */
export function detectOnboardingNeed(
  master: MasterMemory | null,
  workspace: WorkspaceMemory | null,
): OnboardingNeed {
  return {
    master: master !== null && isMasterUserSkeleton(master.user.content),
    workspace: workspace !== null && isWorkspaceRoleUnset(workspace.meta.publicRole),
  };
}
