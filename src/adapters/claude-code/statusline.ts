/**
 * CC statusline 入口（CC adapter 计划 §生命周期：只读 runtime → Pi 同
 * 格式 footer）。
 *
 * stdin＝statusline 专属 JSON（workspace.current_dir／model.display_name，
 * 实测 CC 2.1.227/228）；stdout 首行＝footer 文本，与 Pi footer 逐字同
 * 格式（cc-ports.renderFooterLine 单一模板）。
 *
 * access="read-only"：statusline 高频触发，绝不写任何状态（不注册、
 * 不修投影、不过期 proposal、不探锁）。任何异常都输出格式合法的
 * unavailable 行——statusline 崩溃不可见即静默丢状态，违反 §16。
 */
import {
  EXIT_OK,
  asHookInput,
  emitStdoutLine,
  readStdinJson,
  runAsHookEntry,
} from "./cc-hook-io.js";
import type { CcStatuslineInput } from "./cc-hook-io.js";
import { renderFooterLine } from "./cc-ports.js";
import { buildCcRuntime } from "./cc-runtime.js";

export async function main(): Promise<number> {
  const input = asHookInput<CcStatuslineInput>(await readStdinJson());
  const cwd = input.workspace?.current_dir ?? input.cwd ?? process.cwd();
  try {
    const { runtime } = buildCcRuntime({
      cwd,
      sessionId: input.session_id ?? null,
      access: "read-only",
    });
    emitStdoutLine(renderFooterLine(runtime.statusSnapshot()));
  } catch {
    // 兜底行沿用同一模板字段序（agentName／layers／revision／health）。
    emitStdoutLine(
      renderFooterLine({ agentName: "unbound", layers: "unavailable", revision: 0, health: "error" }),
    );
  }
  return EXIT_OK;
}

// 仅作为进程直接入口时执行（import 零副作用——沙箱铁律执法点；
// bin/cc-statusline.js 经显式调用 main() 启动）。
runAsHookEntry(import.meta.url, main);
