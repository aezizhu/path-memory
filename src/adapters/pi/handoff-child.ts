/**
 * Handoff 目标侧子进程适配（02-架构方案 §10.3，03-完整开发计划 Phase 7
 * 工作项 10／11／14）。
 *
 * - session_start：校验 resolver 解析出的 workspace UUID 与
 *   PI_WSM_EXPECTED_WORKSPACE 一致；失配 → stderr 标记＋退出码 86，
 *   broker 侧回报 failed(workspace-mismatch)；
 * - 任务正文：从 0600 任务文件读取并注入本会话上下文（模型不读该文件）；
 * - 工具层路径拒绝（三层数据边界第 1 层／AC-22）：`tool_call` 事件拦截
 *   read／grep／find／ls／write／edit／bash，拒绝越权路径并写审计。
 */
import fs from "node:fs";
import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { appendAuditLineSync } from "../../storage/registry/atomic-file.js";
import { registryLayout } from "../../storage/registry/registry-paths.js";
import {
  buildBoundary,
  decideChildBash,
  decideChildRead,
  decideChildWrite,
} from "../../collaboration/data-boundary.js";
import type { BoundaryDecision, HandoffBoundary } from "../../collaboration/data-boundary.js";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
  WORKSPACE_MISMATCH_EXIT_CODE,
  WORKSPACE_MISMATCH_MARKER,
} from "../../collaboration/handoff-protocol.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";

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

/**
 * 目标绑定校验（工作项 11）：resolver 解析结果必须等于
 * PI_WSM_EXPECTED_WORKSPACE；失配立即退出（不执行任务），审计留痕。
 * 返回 true＝校验通过；exit 注入便于测试（生产为 process.exit）。
 */
export function enforceChildWorkspaceBinding(
  runtime: WorkspaceMemoryRuntime,
  child: HandoffChildEnv,
  exit: (code: number) => void = (code) => process.exit(code),
): boolean {
  const resolved = runtime.workspaceId;
  if (resolved === child.expectedWorkspaceId) return true;
  try {
    appendAuditLineSync(registryLayout(runtime.storageRoot).auditDir, {
      event: "handoff-workspace-mismatch",
      handoffId: child.handoffId,
      expected: child.expectedWorkspaceId,
      resolved,
      cwd: runtime.cwd,
    });
  } catch {
    // 审计失败不阻断退出路径。
  }
  // stderr 标记＋专用退出码：broker 以此归档 failed(workspace-mismatch)。
  console.error(
    `${WORKSPACE_MISMATCH_MARKER}: expected=${child.expectedWorkspaceId} resolved=${String(resolved)}`,
  );
  exit(WORKSPACE_MISMATCH_EXIT_CODE);
  return false;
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

/** 注入本会话上下文的任务段（before_agent_start 追加）。 */
export function buildChildTaskOverlay(packet: string): string {
  return [
    "# Handoff Task Context",
    "",
    "本会话是一次跨 Agent handoff 的目标执行会话；任务正文如下（已由记忆扩展注入，无需读取任务文件）：",
    "",
    packet,
  ].join("\n");
}

/** 从内建工具输入中提取路径类参数（read/grep/find/ls 的 path；缺省 cwd）。 */
function pathOfInput(input: Record<string, unknown>): string | null {
  const p = input.path;
  return typeof p === "string" && p.length > 0 ? p : null;
}

export interface HandoffChildGuardWiring {
  readonly getRuntime: () => WorkspaceMemoryRuntime | null;
  readonly env?: NodeJS.ProcessEnv;
}

/** 由 runtime＋子进程环境构造边界（storageRoot 来自当前 runtime）。 */
export function boundaryFromRuntime(
  runtime: WorkspaceMemoryRuntime,
  child: HandoffChildEnv,
  env: NodeJS.ProcessEnv,
): HandoffBoundary {
  return buildBoundary({
    storageRoot: runtime.storageRoot,
    targetWorkspaceRoot: runtime.resolved?.rootPath ?? runtime.cwd,
    targetWorkspaceId: child.expectedWorkspaceId,
    agentDir: env.PI_CODING_AGENT_DIR,
  });
}

/**
 * 工具层路径拒绝（AC-22）：注册 `tool_call` 拦截。非 handoff 子进程不
 * 干预；被拒调用写 `handoff-path-denied` 审计并 block。
 */
export function registerHandoffChildGuard(pi: ExtensionAPI, wiring: HandoffChildGuardWiring): void {
  pi.on("tool_call", async (event: ToolCallEvent) => {
    const env = wiring.env ?? process.env;
    const child = detectHandoffChild(env);
    if (!child) return undefined;
    const runtime = wiring.getRuntime();
    if (!runtime) return undefined;
    const boundary = boundaryFromRuntime(runtime, child, env);
    const cwd = runtime.cwd;

    let decision: BoundaryDecision = { allow: true };
    const input = event.input as Record<string, unknown>;
    switch (event.toolName) {
      case "read":
      case "grep":
      case "find":
      case "ls": {
        const target = pathOfInput(input);
        decision = decideChildRead(boundary, target ?? cwd, cwd);
        break;
      }
      case "write":
      case "edit": {
        const target = pathOfInput(input);
        decision = target
          ? decideChildWrite(boundary, target, cwd)
          : { allow: false, reason: "write/edit 缺少 path 参数", attemptedPath: "" };
        break;
      }
      case "bash": {
        const command = typeof input.command === "string" ? input.command : "";
        decision = decideChildBash(boundary, command);
        break;
      }
      default:
        return undefined;
    }
    if (decision.allow) return undefined;
    try {
      appendAuditLineSync(registryLayout(runtime.storageRoot).auditDir, {
        event: "handoff-path-denied",
        handoffId: child.handoffId,
        toolName: event.toolName,
        attemptedPath: decision.attemptedPath,
        reason: decision.reason,
      });
    } catch {
      // 审计失败仍必须拒绝（fail closed）。
    }
    return { block: true, reason: decision.reason };
  });
}
