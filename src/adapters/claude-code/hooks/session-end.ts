/**
 * SessionEnd hook（CC adapter 计划 §生命周期：dispose(session_id)，有界）。
 *
 * 存储层写入全部同步完成于各操作内，无挂起缓冲（同 Pi session_shutdown
 * 语义）——本 hook 不构建 runtime，只清理会话小文件：
 * - 删除本会话 core 快照；
 * - lastUserPrompt 仅当仍归属本会话才删（并发同 cwd 会话不误删）；
 * - TTL 清扫（单次删除数有上限，绝不无限阻塞退出）。
 * 恒 exit 0。
 */
import { EXIT_OK, asHookInput, readStdinJson, runAsHookEntry } from "../cc-hook-io.js";
import type { CcSessionEndInput } from "../cc-hook-io.js";
import { resolveCcStorageRoot } from "../cc-runtime.js";
import { removeSessionState, sweepExpiredSessionState } from "../session-state.js";

export async function main(): Promise<number> {
  const input = asHookInput<CcSessionEndInput>(await readStdinJson());
  try {
    const { storageRoot } = resolveCcStorageRoot(process.env);
    const sessionId = input.session_id ?? null;
    if (sessionId !== null) {
      removeSessionState(storageRoot, sessionId, input.cwd ?? null);
    }
    sweepExpiredSessionState(storageRoot);
  } catch {
    // dispose 路径绝不抛错、绝不阻断 CC 退出。
  }
  return EXIT_OK;
}

// 仅作为进程直接入口时执行（import 零副作用——沙箱铁律执法点）。
runAsHookEntry(import.meta.url, main);
