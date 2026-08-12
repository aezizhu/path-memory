/**
 * PreToolUse hook——CC-2 注册占位（CC adapter 计划 §生命周期）。
 *
 * CC-3 在此填充：(a) handoff-child 三层数据边界守卫（deny＋审计）；
 * (b) 高危动作 gate-token 预确认（permissionDecision ask＋Pi 确认体
 * 逐字 reason）。在那之前本 hook 读毕 stdin 即 exit 0 不表态——
 * 不输出任何 permissionDecision，也不构建 runtime（高频路径零开销；
 * 高危写此刻由 CcConfirmation 桩在 MCP 面 fail closed 兜底）。
 */
import { EXIT_OK, readStdinJson, runAsHookEntry } from "../cc-hook-io.js";

export async function main(): Promise<number> {
  await readStdinJson();
  return EXIT_OK;
}

// 仅作为进程直接入口时执行（import 零副作用——沙箱铁律执法点）。
runAsHookEntry(import.meta.url, main);
