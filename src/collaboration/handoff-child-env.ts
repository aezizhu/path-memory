/**
 * Handoff 目标侧子进程环境适配（02-架构方案 §10.3；CC-1 自
 * adapters/pi/handoff-child.ts 移入，归 handoff-protocol 旁）。
 *
 * 只读 env／fs，host-neutral：Pi 与 CC 子进程共用同一线协议
 * （PI_WSM_* 环境变量＋0600 任务文件）。
 * - 任务正文：从 0600 任务文件读取并注入会话上下文（模型不读该文件）；
 * - 绑定校验与工具层路径拒绝仍留在各宿主 adapter（依赖宿主事件面）。
 */
import fs from "node:fs";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
} from "./handoff-protocol.js";

export interface HandoffChildEnv {
  readonly handoffId: string;
  readonly taskFile: string;
  readonly depth: number;
  readonly expectedWorkspaceId: string;
}

/** 从环境变量识别 handoff 子进程（§10.3 元数据经环境变量传递）。 */
export function detectHandoffChild(env: NodeJS.ProcessEnv = process.env): HandoffChildEnv | null {
  const handoffId = env[ENV_HANDOFF_ID];
  const expected = env[ENV_EXPECTED_WORKSPACE];
  if (!handoffId || !expected) return null;
  const depth = Number.parseInt(env[ENV_HANDOFF_DEPTH] ?? "0", 10);
  return {
    handoffId,
    taskFile: env[ENV_HANDOFF_FILE] ?? "",
    depth: Number.isFinite(depth) && depth >= 0 ? depth : 0,
    expectedWorkspaceId: expected,
  };
}

/** 任务正文读取（0600 文件；模型无需也不应以工具读取该文件）。 */
export function readChildTaskPacket(child: HandoffChildEnv): string | null {
  if (!child.taskFile) return null;
  try {
    return fs.readFileSync(child.taskFile, "utf-8");
  } catch {
    return null;
  }
}

/** 注入本会话上下文的任务段（宿主在 session 起始注入点追加）。 */
export function buildChildTaskOverlay(packet: string): string {
  return [
    "# Handoff Task Context",
    "",
    "本会话是一次跨 Agent handoff 的目标执行会话；任务正文如下（已由记忆扩展注入，无需读取任务文件）：",
    "",
    packet,
  ].join("\n");
}
