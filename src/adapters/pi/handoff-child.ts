/**
 * Handoff 目标侧子进程适配——Pi 宿主部分（02-架构方案 §10.3，03-完整
 * 开发计划 Phase 7 工作项 10／11／14）。
 *
 * CC-1 提升：detectHandoffChild／readChildTaskPacket／buildChildTaskOverlay
 * 已移入 src/collaboration/handoff-child-env.ts（host-neutral，只读
 * env/fs），此处 re-export 保持既有导入路径。本文件保留依赖 Pi 事件面
 * 的部分：
 * - session_start：校验 resolver 解析出的 workspace UUID 与
 *   PI_WSM_EXPECTED_WORKSPACE 一致；失配 → stderr 标记＋退出码 86，
 *   broker 侧回报 failed(workspace-mismatch)；
 * - 工具层路径拒绝（三层数据边界第 1 层／AC-22）：`tool_call` 事件拦截
 *   read／grep／find／ls／write／edit／bash，拒绝越权路径并写审计。
 */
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
  WORKSPACE_MISMATCH_EXIT_CODE,
  WORKSPACE_MISMATCH_MARKER,
} from "../../collaboration/handoff-protocol.js";
import { detectHandoffChild } from "../../collaboration/handoff-child-env.js";
import type { HandoffChildEnv } from "../../collaboration/handoff-child-env.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";

export {
  buildChildTaskOverlay,
  detectHandoffChild,
  readChildTaskPacket,
} from "../../collaboration/handoff-child-env.js";
export type { HandoffChildEnv } from "../../collaboration/handoff-child-env.js";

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
