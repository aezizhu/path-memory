/**
 * PreToolUse hook——高危动作 gate-token 预确认（CC adapter 计划 §生命周期
 * ／§Confirmation gate-token 握手；CC-3 完整实现）。
 *
 * 分派：
 * (a) 非 workspace_memory 且非 handoff-child → 读毕 stdin 即 exit 0，
 *     不表态、不构建 runtime（高频路径零开销）；
 * (b) workspace_memory 高危集合（write master/overwrite、promote、forget、
 *     restore、export、rebind、accept）→ 只读 runtime 预计算 governance
 *     同款确认体（gate-preview.ts，text-diff.ts 同源 diff）：
 *     - 交互（tui）→ 写单次使用 gate token（cc-gates/，TTL 600s）＋
 *       permissionDecision:"ask"，reason＝Pi 确认体逐字（title＋detail＋
 *       diff，diff 4000 字符截断同 PiConfirmation 的截断注记格式）；
 *     - 非交互（print／handoff-child）→ "deny" 且不写 token（fail closed）；
 *     - 预览判定 not-gated（列表分支／proposal-only 路径等）→ 不表态；
 * (c) handoff-child 的非 workspace_memory 工具 → 三层数据边界守卫，
 *     CC-4 落地（复用 data-boundary.ts 决策＋cc-tool-names 映射）；本阶段
 *     骨架不表态。
 *
 * 门控候选内的任何异常 → deny（绝不因 hook 异常放行高危动作）；确认层
 * CcConfirmation 无 token 仍 fail closed——本 hook 被删除也不破防。
 */
import { detectHandoffChild } from "../../../collaboration/handoff-child-env.js";
import { WORKSPACE_MEMORY_TOOL_NAME } from "../../shared/memory-actions.js";
import {
  EXIT_OK,
  asHookInput,
  emitHookOutput,
  permissionDecisionOutput,
  readStdinJson,
  runAsHookEntry,
} from "../cc-hook-io.js";
import type { CcPreToolUseInput } from "../cc-hook-io.js";
import { toCcHostMode } from "../cc-ports.js";
import { buildCcRuntime } from "../cc-runtime.js";
import { issueGateToken, sweepExpiredGateTokens } from "../gate-token.js";
import { HIGH_RISK_CANDIDATE_ACTIONS, previewHighRiskAction } from "../gate-preview.js";
import { loadLastUserPrompt } from "../session-state.js";

/** ask reason 中 diff 的截断上限（计划 §Confirmation：4000 字符）。 */
export const GATE_DIFF_TRUNCATE_AT = 4_000;

/**
 * workspace_memory 的 CC 工具名匹配：MCP 工具在 CC 内呈现为
 * `mcp__<serverRef>__<tool>`（serverRef 因插件命名空间可变，本插件的
 * server 名为 workspace-memory）；裸名兜底覆盖测试与未来接线形态。
 */
export function isWorkspaceMemoryToolName(toolName: string): boolean {
  return (
    toolName === WORKSPACE_MEMORY_TOOL_NAME ||
    (toolName.startsWith("mcp__") && toolName.endsWith(`__${WORKSPACE_MEMORY_TOOL_NAME}`))
  );
}

/**
 * ask reason＝Pi 确认体逐字（PiConfirmation 打进对话正文的完整内容体：
 * `【待确认】${title}\n\n${detail}[\n\n── diff ──\n${diff}]`），diff 超过
 * 4000 字符按 PiConfirmation 同款注记截断。
 */
export function renderConfirmationReason(preview: {
  readonly title: string;
  readonly detail: string;
  readonly diff: string | null;
}): string {
  const full = [preview.detail];
  if (preview.diff !== null && preview.diff.trim().length > 0) {
    const diff =
      preview.diff.length > GATE_DIFF_TRUNCATE_AT
        ? `${preview.diff.slice(0, GATE_DIFF_TRUNCATE_AT)}\n…（diff 截断，共 ${preview.diff.length} 字节）`
        : preview.diff;
    full.push("", "── diff ──", diff);
  }
  return `【待确认】${preview.title}\n\n${full.join("\n")}`;
}

/**
 * (c) handoff-child 三层数据边界守卫——CC-4 在此落地（data-boundary.ts
 * 决策＋cc-tool-names 的 read/grep/glob/write/edit/bash 目标路径判定，
 * 越界 deny＋审计）。骨架先行：返回 null＝本阶段不表态。
 */
function guardHandoffChildTool(_input: Partial<CcPreToolUseInput>): { reason: string } | null {
  return null;
}

export async function main(): Promise<number> {
  const input = asHookInput<CcPreToolUseInput>(await readStdinJson());
  const env = process.env;
  const child = detectHandoffChild(env);
  const toolName = input.tool_name ?? "";

  // (a) 非目标工具＋非 handoff child：早退，不构建 runtime。
  if (!isWorkspaceMemoryToolName(toolName)) {
    if (child) {
      const verdict = guardHandoffChildTool(input);
      if (verdict !== null) {
        emitHookOutput(permissionDecisionOutput("deny", verdict.reason));
      }
    }
    return EXIT_OK;
  }

  // (b) workspace_memory 高危门控。非候选动作（status/read/search/propose
  // 等）不表态、不构建 runtime。
  const toolInput =
    typeof input.tool_input === "object" && input.tool_input !== null ? input.tool_input : {};
  const rawAction = toolInput.action;
  if (typeof rawAction !== "string" || !HIGH_RISK_CANDIDATE_ACTIONS.has(rawAction)) {
    return EXIT_OK;
  }

  const cwd = input.cwd ?? env.CLAUDE_PROJECT_DIR ?? process.cwd();
  try {
    const { runtime, storageRoot } = buildCcRuntime({
      cwd,
      sessionId: input.session_id ?? null,
      permissionMode: input.permission_mode ?? null,
      access: "read-only",
    });
    const lastPrompt = loadLastUserPrompt(storageRoot, cwd)?.prompt ?? "";
    const preview = previewHighRiskAction(runtime, toolInput, lastPrompt);

    if (preview.kind === "not-gated") return EXIT_OK;
    if (preview.kind === "deny") {
      emitHookOutput(permissionDecisionOutput("deny", preview.reason));
      return EXIT_OK;
    }

    // 非交互（print／handoff-child）→ deny 且不写 token（fail closed）。
    const mode = toCcHostMode(env);
    if (mode !== "tui") {
      emitHookOutput(
        permissionDecisionOutput(
          "deny",
          `非交互模式（${mode}）不得执行需确认的高危记忆动作（fail closed）：${preview.title}`,
        ),
      );
      return EXIT_OK;
    }

    // 交互：签发单次使用 token（TTL 600s），MCP 内 CcConfirmation 原子消费。
    sweepExpiredGateTokens(storageRoot);
    issueGateToken(storageRoot, input.session_id ?? "", toolInput, preview.action);
    emitHookOutput(permissionDecisionOutput("ask", renderConfirmationReason(preview)));
    return EXIT_OK;
  } catch (error) {
    // 高危候选上的异常一律 fail closed：deny 而非放行（确认层无 token
    // 仍会兜底拒绝，此处 deny 让用户直接看到原因）。
    emitHookOutput(
      permissionDecisionOutput(
        "deny",
        `workspace-memory 高危门控异常（fail closed）：${String(error)}`,
      ),
    );
    return EXIT_OK;
  }
}

// 仅作为进程直接入口时执行（import 零副作用——沙箱铁律执法点）。
runAsHookEntry(import.meta.url, main);
