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
 * (c) handoff-child 的非 workspace_memory 工具 → 三层数据边界守卫
 *     （CC-4：复用 data-boundary.ts 决策＋cc-tool-names 类别映射）：
 *     - 绑定校验（PI_WSM_EXPECTED_WORKSPACE）失配 → 审计＋stderr 标记＋
 *       continue:false＋exit 2（同 session-start；此处再执一次是纵深防御）；
 *     - Read/Grep/Glob/Write/Edit/MultiEdit/NotebookEdit/Bash 越界 →
 *       deny＋`handoff-path-denied` 审计；界内／无路径语义工具不表态。
 *
 * 门控候选内的任何异常 → deny（绝不因 hook 异常放行高危动作）；确认层
 * CcConfirmation 无 token 仍 fail closed——本 hook 被删除也不破防。
 */
import { detectHandoffChild } from "../../../collaboration/handoff-child-env.js";
import type { HandoffChildEnv } from "../../../collaboration/handoff-child-env.js";
import { WORKSPACE_MISMATCH_MARKER } from "../../../collaboration/handoff-protocol.js";
import { appendAuditLineSync } from "../../../storage/registry/atomic-file.js";
import { registryLayout } from "../../../storage/registry/registry-paths.js";
import { WORKSPACE_MEMORY_TOOL_NAME } from "../../shared/memory-actions.js";
import {
  auditChildPathDenied,
  ccBoundaryFromRuntime,
  ccGrantedToolNames,
  decideCcChildToolCall,
} from "../handoff-guard.js";
import { ccToolCategory } from "../cc-tool-names.js";
import {
  EXIT_BLOCKING_ERROR,
  EXIT_OK,
  asHookInput,
  emitHookOutput,
  emitStderr,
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
 * (c) handoff-child 三层数据边界守卫（CC-4；对位 pi/handoff-child.ts 的
 * tool_call 拦截）。只读 runtime（绝不写状态）：
 * 1. 绑定校验：resolver 解析结果 ≠ PI_WSM_EXPECTED_WORKSPACE → 审计＋
 *    stderr 标记＋continue:false＋exit 2（不执行任务，fail closed）；
 * 2. 边界判定：Read/Grep/Glob/Write/Edit/MultiEdit/NotebookEdit/Bash 经
 *    decideCcChildToolCall 越界 → deny＋`handoff-path-denied` 审计；
 * 3. 守卫自身异常 → deny（无法证明界内即拒绝）。
 */
function guardHandoffChildTool(
  input: Partial<CcPreToolUseInput>,
  child: HandoffChildEnv,
  env: NodeJS.ProcessEnv,
): number {
  const toolName = input.tool_name ?? "";
  // memory 面（MCP workspace_memory）由 (b) 高危门控＋runtime 治理覆盖，
  // 不在此表态；其余一切工具——含 WebFetch／WebSearch／Task／第三方 mcp__*
  // ——都必须经授权判定，未授予即拒绝（--allowedTools 与用户全局 allow 取
  // 并集，不能当硬沙箱用）。
  if (ccToolCategory(toolName) === "memory") return EXIT_OK;
  const cwd = input.cwd ?? env.CLAUDE_PROJECT_DIR ?? process.cwd();
  try {
    const { runtime, storageRoot } = buildCcRuntime({
      cwd,
      sessionId: input.session_id ?? null,
      permissionMode: input.permission_mode ?? null,
      access: "read-only",
    });
    if (runtime.workspaceId !== child.expectedWorkspaceId) {
      try {
        appendAuditLineSync(registryLayout(storageRoot).auditDir, {
          event: "handoff-workspace-mismatch",
          handoffId: child.handoffId,
          expected: child.expectedWorkspaceId,
          resolved: runtime.workspaceId,
          cwd,
          host: "claude-code",
        });
      } catch {
        // 审计失败不阻断退出路径。
      }
      emitStderr(
        `${WORKSPACE_MISMATCH_MARKER}: expected=${child.expectedWorkspaceId} resolved=${String(runtime.workspaceId)}`,
      );
      emitHookOutput({
        continue: false,
        stopReason:
          "workspace-memory handoff 目标绑定失配：工具调用中止（fail closed，不执行任务包）",
      });
      return EXIT_BLOCKING_ERROR;
    }
    const toolInput =
      typeof input.tool_input === "object" && input.tool_input !== null ? input.tool_input : {};
    const boundary = ccBoundaryFromRuntime(runtime, child, env);
    const granted = ccGrantedToolNames(storageRoot, child);
    const decision = decideCcChildToolCall(boundary, toolName, toolInput, cwd, granted);
    if (decision !== null && !decision.allow) {
      auditChildPathDenied(storageRoot, child, toolName, decision);
      emitHookOutput(permissionDecisionOutput("deny", decision.reason));
    }
    return EXIT_OK;
  } catch (error) {
    // 守卫异常一律 fail closed：无法证明界内即拒绝。
    emitHookOutput(
      permissionDecisionOutput(
        "deny",
        `handoff 子进程边界守卫异常（fail closed）：${String(error)}`,
      ),
    );
    return EXIT_OK;
  }
}

export async function main(): Promise<number> {
  const input = asHookInput<CcPreToolUseInput>(await readStdinJson());
  const env = process.env;
  const child = detectHandoffChild(env);
  const toolName = input.tool_name ?? "";

  // (a) 非目标工具：handoff child 走 (c) 边界守卫，否则早退不构建 runtime。
  if (!isWorkspaceMemoryToolName(toolName)) {
    if (child) return guardHandoffChildTool(input, child, env);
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
    // pin＝预览所依据的层与 revision：消费侧核对漂移（TOCTOU 闭合）。
    issueGateToken(
      storageRoot,
      input.session_id ?? "",
      toolInput,
      preview.action,
      Date.now(),
      preview.pin,
    );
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
