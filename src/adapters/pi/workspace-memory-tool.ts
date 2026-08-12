/**
 * `workspace_memory` 工具——Pi 注册面（02-架构方案 §6.9，03-完整开发计划
 * Phase 6 工作项 5／9）。
 *
 * CC-1 提升：schema／envelope／executeAction 已抽至
 * src/adapters/shared/memory-actions.ts；本文件只保留 Pi 宿主装配：
 * - 注册枚举保持全量 15 动作不变（adapter-gated rebind/accept 仅 CC
 *   工具面注册；Pi 对应流程走 /memory-rebind 与 /memory-inbox 命令面）；
 * - ActionDeps 注入：queue＝Pi withFileMutationQueue（工作项 9：进程内
 *   per-file 队列，跨进程锁由 store 层 AtomicLockCoordinator 叠加执法）、
 *   buildCollabHandles＝Pi collab-wiring（缺省 PiAgentExecutor）、
 *   hostInfo＝{Pi, PI_VERSION}、env＝process.env。
 */
import { withFileMutationQueue, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  executeAction,
  PI_TOOL_PARAMETERS,
  ToolError,
  WORKSPACE_MEMORY_TOOL_NAME,
} from "../shared/memory-actions.js";
import type { ActionDeps } from "../shared/memory-actions.js";
import { buildCollab } from "./collab-wiring.js";
import { resolvePiStorageRoot } from "./storage-root.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";

export {
  ALL_ACTIONS,
  COLLAB_ACTIONS,
  NON_COLLAB_ACTIONS,
  WORKSPACE_MEMORY_TOOL_NAME,
} from "../shared/memory-actions.js";

export interface ToolWiring {
  /** 当前 runtime 获取器（session_start 重建后自然切换）。 */
  readonly getRuntime: () => WorkspaceMemoryRuntime | null;
}

/** 注册 `workspace_memory` 工具（Phase 6 工作项 5）。 */
export function registerWorkspaceMemoryTool(pi: ExtensionAPI, wiring: ToolWiring): void {
  const deps: ActionDeps = {
    getRuntime: wiring.getRuntime,
    queue: withFileMutationQueue,
    buildCollabHandles: (runtime) => buildCollab(runtime),
    hostInfo: {
      hostName: "Pi",
      hostVersion: PI_VERSION,
      // getter：doctor 每次调用新鲜解析决策分支（CC-5 共享 resolver）。
      get storageSource(): string {
        return resolvePiStorageRoot().source;
      },
    },
    env: process.env,
  };
  pi.registerTool({
    name: WORKSPACE_MEMORY_TOOL_NAME,
    label: "Workspace Memory",
    description:
      "分层工作区记忆（Master 实时共享基线 + Workspace 私有 overlay）。" +
      "动作：status/initialize/read/list/search/write/propose/promote/forget/restore/export/doctor" +
      "＋协作 agents/handoff/inbox（handoff 创建仅落 pending，执行须用户确认）。" +
      "长期写入需要用户明确记忆意图或经确认的 proposal；模型自主学习请用 propose（或 write 落 daily 层）。" +
      "secret/credential 一律拒绝持久化。",
    promptSnippet: "读写当前工作区的分层长期记忆（写入受治理：确认/提案/审计）",
    promptGuidelines: [
      "用户明确要求记住某事时，调用 workspace_memory 的 write（layer=workspace, file=MEMORY.md, mutation=append）并填写 reason。",
      "workspace_memory 的自主学习只允许 propose 或 daily 层写入；不要尝试直接改写 master。",
    ],
    parameters: PI_TOOL_PARAMETERS,
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        const envelope = await executeAction(params, deps);
        return {
          content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }],
          details: envelope,
        };
      } catch (error) {
        if (error instanceof ToolError) {
          // §6.9：错误时 isError——以抛错让 Pi 标记，正文携带结构化 envelope。
          throw error;
        }
        throw new ToolError({
          action: params.action,
          workspaceId: wiring.getRuntime()?.workspaceId ?? null,
          layer: params.layer ?? null,
          revision: null,
          fileOrRecordId: null,
          readBackVerified: false,
          durability: null,
          needsConfirmation: false,
          outcome: "error",
          error: String(error),
        });
      }
    },
  });
}
