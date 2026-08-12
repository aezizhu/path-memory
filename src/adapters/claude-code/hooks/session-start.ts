/**
 * SessionStart hook（CC adapter 计划 §生命周期：startup/resume/clear/compact）。
 *
 * - full runtime 重建（注册＋投影修复＋proposal 过期，同 Pi session_start）；
 * - handoff child → 绑定校验（失配：审计＋stderr 标记＋continue:false＋
 *   exit 2，fail closed 不执行任务）＋任务包注入；
 * - overlay 核心前缀经 hookSpecificOutput.additionalContext 注入
 *   （ADR-11 替代机制：core 每 SessionStart/compact/resume 注入一次，
 *   后续 turn 只 append 检索段——见 user-prompt-submit）；
 * - core 快照落盘（跨 hook 进程转递 checkpoint 状态）＋TTL 清扫；
 * - degraded → systemMessage 必达用户（§6.6：读取失败不折叠为空记忆）。
 *
 * 除 handoff 失配外恒 exit 0：记忆扩展异常绝不阻断 CC 会话本体（§16）。
 */
import { composeContext, takeCoreSnapshot } from "../../../core/services/composer.js";
import { appendAuditLineSync } from "../../../storage/registry/atomic-file.js";
import { registryLayout } from "../../../storage/registry/registry-paths.js";
import { WORKSPACE_MISMATCH_MARKER } from "../../../collaboration/handoff-protocol.js";
import {
  buildChildTaskOverlay,
  detectHandoffChild,
  readChildTaskPacket,
} from "../../../collaboration/handoff-child-env.js";
import {
  EXIT_BLOCKING_ERROR,
  EXIT_OK,
  additionalContextOutput,
  asHookInput,
  emitHookOutput,
  emitStderr,
  readStdinJson,
  runAsHookEntry,
} from "../cc-hook-io.js";
import type { CcSessionStartInput } from "../cc-hook-io.js";
import { buildCcRuntime } from "../cc-runtime.js";
import { saveSessionSnapshot, sweepExpiredSessionState } from "../session-state.js";

export async function main(): Promise<number> {
  const input = asHookInput<CcSessionStartInput>(await readStdinJson());
  const env = process.env;
  const cwd = input.cwd ?? env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const sessionId = input.session_id ?? null;

  try {
    const { runtime, storageRoot } = buildCcRuntime({
      cwd,
      sessionId,
      permissionMode: input.permission_mode ?? null,
      access: "full",
    });

    // handoff 子进程：目标绑定校验（§10.3——失配立即中止，不执行任务）。
    const child = detectHandoffChild(env);
    if (child && runtime.workspaceId !== child.expectedWorkspaceId) {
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
          "workspace-memory handoff 目标绑定失配：会话中止（fail closed，不执行任务包）",
      });
      return EXIT_BLOCKING_ERROR;
    }

    // SessionStart 无用户 prompt：core-only 组装（检索段随 turn 注入）。
    const composeInput = runtime.previewInput("");
    const compose = composeContext(composeInput);
    let contextText = compose.corePrefixText;
    if (child) {
      const packet = readChildTaskPacket(child);
      if (packet !== null) contextText += `\n\n${buildChildTaskOverlay(packet)}`;
    }

    // ADR-11 checkpoint 快照落盘（UserPromptSubmit 据此判定受控刷新）。
    const warnings: string[] = [];
    if (sessionId !== null) {
      try {
        saveSessionSnapshot(
          storageRoot,
          sessionId,
          cwd,
          takeCoreSnapshot(composeInput.workspaceId, compose, "session-start"),
        );
      } catch (error) {
        // 快照失败非致命：后续每 turn 退化为全量核心重注入（安全方向），
        // 但必须让用户知道。
        warnings.push(`core 快照落盘失败（后续 turn 将全量重注入核心段）：${String(error)}`);
      }
      sweepExpiredSessionState(storageRoot);
    }

    // degraded → systemMessage 必达用户（对位 Pi session_start 的 notify）。
    let systemMessage: string | undefined;
    const snapshot = runtime.statusSnapshot();
    if (!runtime.available) {
      systemMessage = `workspace memory unavailable：${runtime.fatalError}`;
    } else if (snapshot.health !== "healthy" || warnings.length > 0) {
      const reasons = [...runtime.degradedReasons.slice(0, 3), ...warnings].join("；");
      systemMessage = `workspace memory degraded（${input.source ?? "startup"}）：${
        reasons || "层读取失败，详见 /memory-doctor"
      }`;
    }

    emitHookOutput(
      additionalContextOutput(
        "SessionStart",
        contextText,
        systemMessage !== undefined ? { systemMessage } : {},
      ),
    );
    return EXIT_OK;
  } catch (error) {
    // 组装失败也不得静默：注入显式 degraded 声明（不伪造"已记住"），
    // 且绝不阻断 CC 会话（对位 Pi before_agent_start 的 catch 路径）。
    emitHookOutput(
      additionalContextOutput(
        "SessionStart",
        "# Workspace Memory Context\n\n" +
          `记忆注入失败（degraded）：${String(error)}\n` +
          "本会话未注入长期记忆；不得声称已加载或已记住任何内容。",
        { systemMessage: `workspace memory unavailable：${String(error)}` },
      ),
    );
    return EXIT_OK;
  }
}

// 仅作为进程直接入口时执行（import 零副作用——沙箱铁律执法点）。
runAsHookEntry(import.meta.url, main);
