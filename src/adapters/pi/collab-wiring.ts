/**
 * Pi shim（CC-1 shared 提升）：协作面装配实现已上移至
 * src/adapters/shared/collab-wiring.ts（executor 必传、agentDir 参数化）。
 * 本文件补回 Pi 侧缺省值，保持既有签名与行为不变：
 * - buildCollab 的 executor 缺省 PiAgentExecutor（§10.3 形态）；
 * - boundaryForTarget 的 agentDir 取 process.env.PI_CODING_AGENT_DIR。
 */
import { loadCollaborationConfig } from "../../collaboration/collab-config.js";
import { PiAgentExecutor } from "../../collaboration/pi-agent-executor.js";
import type { AgentExecutorPort } from "../../core/ports/agent-executor-port.js";
import type { WorkspaceId } from "../../core/domain/ids.js";
import type { HandoffBoundary } from "../../collaboration/data-boundary.js";
import {
  buildCollab as buildCollabShared,
  boundaryForTarget as boundaryForTargetShared,
} from "../shared/collab-wiring.js";
import type { CollabHandles } from "../shared/collab-wiring.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";

export { listPublicAgents, resolveTargetWorkspace } from "../shared/collab-wiring.js";
export type { CollabHandles } from "../shared/collab-wiring.js";

/** 测试可经 wiring 注入 executor；生产缺省 PiAgentExecutor（§10.3 形态）。 */
export function buildCollab(
  runtime: WorkspaceMemoryRuntime,
  executor?: AgentExecutorPort,
): CollabHandles {
  return buildCollabShared(
    runtime,
    executor ??
      new PiAgentExecutor({
        killGraceMs: loadCollaborationConfig(runtime.storageRoot).killGraceMs,
      }),
  );
}

/** 创建校验用边界（reference realpath 校验的目标 root 来自 Registry）。 */
export function boundaryForTarget(
  runtime: WorkspaceMemoryRuntime,
  toWorkspaceId: WorkspaceId,
): HandoffBoundary | null {
  return boundaryForTargetShared(runtime, toWorkspaceId, process.env.PI_CODING_AGENT_DIR);
}
