/**
 * UserPromptSubmit hook（CC adapter 计划 §生命周期）。
 *
 * - lastUserPrompt 落盘（§6.8 写入意图启发式；MCP server 经 cwd-hash
 *   文件取回）；
 * - `shouldRefreshCore` 判定（hooks 天然在回合间：prompt 已提交、agent
 *   loop 未启动，turnHasOpenToolChain=false 精确）：
 *   - 需刷新（快照缺失／Master revision 变更）→ 发"取代此前核心段"的
 *     完整 core＋检索段，并落盘新快照（controlled-refresh）；
 *   - 无需刷新 → 只发检索段；检索为空 → 零输出（append-only 前缀保持
 *     prompt-cache 稳定，ADR-11 目标保住）。
 * - runtime 以 access="read-only" 构建：本 hook 每 turn 触发，绝不写
 *   store 状态（会话小文件不属 store）。恒 exit 0。
 */
import { composeContext, shouldRefreshCore, takeCoreSnapshot } from "../../../core/services/composer.js";
import {
  EXIT_OK,
  additionalContextOutput,
  asHookInput,
  emitHookOutput,
  readStdinJson,
  runAsHookEntry,
} from "../cc-hook-io.js";
import type { CcUserPromptSubmitInput } from "../cc-hook-io.js";
import { buildCcRuntime } from "../cc-runtime.js";
import {
  loadSessionSnapshot,
  saveLastUserPrompt,
  saveSessionSnapshot,
} from "../session-state.js";

/** 受控刷新的取代声明（ADR-11 append-only 转写：新核心段取代旧段）。 */
export const CORE_SUPERSEDE_NOTE =
  "（Workspace Memory 核心段已更新：本段取代此前注入的全部 Workspace Memory 核心段，以本段为准。）";

export async function main(): Promise<number> {
  const input = asHookInput<CcUserPromptSubmitInput>(await readStdinJson());
  const cwd = input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const sessionId = input.session_id ?? null;
  const prompt = typeof input.prompt === "string" ? input.prompt : "";

  try {
    const { runtime, storageRoot } = buildCcRuntime({
      cwd,
      sessionId,
      permissionMode: input.permission_mode ?? null,
      access: "read-only",
    });

    try {
      saveLastUserPrompt(storageRoot, cwd, sessionId, prompt);
    } catch {
      // 转递失败不阻断注入主路径（写入意图启发式退化为无 prompt 佐证，
      // 政策层按更保守方向落 proposal）。
    }

    const composeInput = runtime.previewInput(prompt);
    const compose = composeContext(composeInput);
    const saved = sessionId !== null ? loadSessionSnapshot(storageRoot, sessionId) : null;
    const refresh = shouldRefreshCore(saved?.snapshot ?? null, {
      isSessionStart: false,
      currentMasterRevision: compose.overlay.masterRevision,
      turnHasOpenToolChain: false,
    });

    if (refresh) {
      if (sessionId !== null) {
        try {
          saveSessionSnapshot(
            storageRoot,
            sessionId,
            cwd,
            takeCoreSnapshot(composeInput.workspaceId, compose, "controlled-refresh"),
          );
        } catch {
          // 快照失败 → 下一 turn 再次全量注入（安全方向，不静默丢核心段）。
        }
      }
      emitHookOutput(
        additionalContextOutput("UserPromptSubmit", `${CORE_SUPERSEDE_NOTE}\n\n${compose.text}`),
      );
      return EXIT_OK;
    }

    if ((composeInput.retrieved ?? []).length > 0) {
      emitHookOutput(additionalContextOutput("UserPromptSubmit", compose.retrievedText));
    }
    // 无检索结果：零输出（不重复注入核心段，保护 prompt cache）。
    return EXIT_OK;
  } catch (error) {
    // 失败不静默：显式 degraded 声明（对位 Pi before_agent_start catch）。
    emitHookOutput(
      additionalContextOutput(
        "UserPromptSubmit",
        "# Workspace Memory Context\n\n" +
          `记忆注入失败（degraded）：${String(error)}\n` +
          "本 turn 未注入长期记忆；不得声称已加载或已记住任何内容。",
      ),
    );
    return EXIT_OK;
  }
}

// 仅作为进程直接入口时执行（import 零副作用——沙箱铁律执法点）。
runAsHookEntry(import.meta.url, main);
