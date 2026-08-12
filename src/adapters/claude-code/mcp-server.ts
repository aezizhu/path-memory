/**
 * workspace-memory stdio MCP server（CC adapter 计划 §文件树；CC-3 实现）。
 *
 * 单工具 `workspace_memory`，inputSchema＝shared/memory-actions 的
 * EXTENDED_TOOL_PARAMETERS（15 动作＋adapter-gated rebind/accept）。每次
 * tools/call 都从中央存储重建 full runtime（Pi "每 session_start 重建"
 * 的高频版；多进程安全由存储层锁＋CAS 保证），并注入：
 * - CcConfirmation gate 事实（本次调用的原始 arguments）——高危动作的
 *   批准凭据是 PreToolUse 签发的单次 gate token（cc-ports.ts 握手）；
 * - lastUserPrompt（session-state 经 cwd-hash 文件转递；写入意图启发式
 *   §6.8 与 Pi 同源）；
 * - shared executeAction 依赖（进程内 per-file 队列、collab 装配、宿主名）。
 *
 * CcAgentExecutor 到 CC-4 才落地：本阶段注入抛错桩——agents/handoff/inbox
 * 的创建与查询照常可用（不触 executor），仅 accept 的实际子进程执行会以
 * 明确的 "CC-4 后可用" 错误失败，绝不伪造执行结果（never fake）。
 *
 * 返回契约（§6.9）：成功＝结构化 envelope JSON；ToolError → isError＋
 * 错误 envelope 正文；degraded 通知经 notices 块必达用户。
 *
 * 入口守卫：仅进程直接入口时连接 stdio；被 import 零副作用（沙箱铁律）。
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Value } from "typebox/value";
import type { AgentExecutionHandle, AgentExecutorPort } from "../../core/ports/agent-executor-port.js";
import { buildCollab } from "../shared/collab-wiring.js";
import { EXTENSION_NAME, EXTENSION_VERSION } from "../shared/doctor-report.js";
import { withSharedFileMutationQueue } from "../shared/file-mutation-queue.js";
import {
  EXTENDED_TOOL_PARAMETERS,
  ToolError,
  WORKSPACE_MEMORY_TOOL_NAME,
  executeAction,
} from "../shared/memory-actions.js";
import type { ActionDeps, MemoryActionParams, ToolEnvelope } from "../shared/memory-actions.js";
import { emitStderr, isDirectEntry } from "./cc-hook-io.js";
import type { CcNotice } from "./cc-ports.js";
import { buildCcRuntime } from "./cc-runtime.js";
import { loadLastUserPrompt } from "./session-state.js";

/**
 * 工具 description＝Pi 注册面 description＋promptSnippet＋promptGuidelines
 * 融合（CC 无独立的 snippet/guidelines 通道），另注明 CC 工具面专属的
 * adapter-gated 动作（CC 斜杠命令是无代码提示模板，rebind/accept 必须经
 * 工具可达）。
 */
export const CC_TOOL_DESCRIPTION =
  "分层工作区记忆（Master 实时共享基线 + Workspace 私有 overlay）。" +
  "动作：status/initialize/read/list/search/write/propose/promote/forget/restore/export/doctor" +
  "＋协作 agents/handoff/inbox（handoff 创建仅落 pending，执行须用户确认）" +
  "＋adapter-gated rebind/accept（仅 CC 工具面）。" +
  "长期写入需要用户明确记忆意图或经确认的 proposal；模型自主学习请用 propose（或 write 落 daily 层）。" +
  "secret/credential 一律拒绝持久化。\n" +
  "用途：读写当前工作区的分层长期记忆（写入受治理：确认/提案/审计）。\n" +
  "使用准则：\n" +
  "- 用户明确要求记住某事时，调用 workspace_memory 的 write（layer=workspace, file=MEMORY.md, mutation=append）并填写 reason。\n" +
  "- workspace_memory 的自主学习只允许 propose 或 daily 层写入；不要尝试直接改写 master。";

/** CcAgentExecutor（CC-4）落地前的诚实桩：spawn 即 reject，绝不伪造执行。 */
export const CC_EXECUTOR_PENDING_MESSAGE =
  "CcAgentExecutor 尚未落地（CC-4 后可用）：CC 宿主暂不能启动 handoff 目标子进程；" +
  "agents/handoff/inbox 的创建与查询照常可用，accept 的实际执行请待 CC-4";

class CcAgentExecutorStub implements AgentExecutorPort {
  async spawn(): Promise<AgentExecutionHandle> {
    throw new Error(CC_EXECUTOR_PENDING_MESSAGE);
  }
}

function errorEnvelope(action: string, outcome: string, error: string): ToolEnvelope {
  return {
    action,
    workspaceId: null,
    layer: null,
    revision: null,
    fileOrRecordId: null,
    readBackVerified: false,
    durability: null,
    needsConfirmation: false,
    outcome,
    error,
  };
}

/** envelope（＋缓冲通知）→ MCP CallToolResult；错误走 isError envelope。 */
function toCallResult(
  envelope: ToolEnvelope,
  notices: readonly CcNotice[],
  isError: boolean,
): CallToolResult {
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(envelope, null, 2) },
  ];
  if (notices.length > 0) {
    content.push({
      type: "text",
      text: `── notices ──\n${notices.map((n) => `[${n.level}] ${n.message}`).join("\n")}`,
    });
  }
  return isError ? { content, isError: true } : { content };
}

export interface McpServerOptions {
  /** 测试注入的环境视图；缺省 process.env。 */
  readonly env?: NodeJS.ProcessEnv;
}

async function handleToolCall(
  server: Server,
  env: NodeJS.ProcessEnv,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  if (name !== WORKSPACE_MEMORY_TOOL_NAME) {
    return toCallResult(errorEnvelope(name, "invalid-params", `unknown tool: ${name}`), [], true);
  }
  if (!Value.Check(EXTENDED_TOOL_PARAMETERS, args)) {
    const first = [...Value.Errors(EXTENDED_TOOL_PARAMETERS, args)][0];
    return toCallResult(
      errorEnvelope(
        typeof args.action === "string" ? args.action : "unknown",
        "invalid-params",
        `schema validation failed：${first ? `${first.instancePath || "/"} ${first.message}` : "invalid arguments"}`,
      ),
      [],
      true,
    );
  }
  const params = args as unknown as MemoryActionParams;

  // 每次调用重建 full runtime（注册＋投影修复＋proposal 过期，同 Pi
  // session_start）；sessionId 在 MCP 内为 null（锁元数据 PID 兜底）。
  const cwd = env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const build = buildCcRuntime({
    cwd,
    sessionId: null,
    permissionMode: null,
    access: "full",
    gateToolInput: args,
    env,
  });
  build.runtime.lastUserPrompt = loadLastUserPrompt(build.storageRoot, cwd)?.prompt ?? "";
  // degraded 必达用户（计划 §Status：MCP envelope 的 notices 块）。
  for (const reason of build.runtime.degradedReasons) {
    build.status.notify("warning", reason);
  }

  const deps: ActionDeps = {
    getRuntime: () => build.runtime,
    queue: withSharedFileMutationQueue,
    buildCollabHandles: (runtime) => buildCollab(runtime, new CcAgentExecutorStub()),
    hostInfo: {
      hostName: "Claude Code",
      hostVersion: server.getClientVersion()?.version ?? "unknown",
    },
    env,
  };

  try {
    const envelope = await executeAction(params, deps);
    return toCallResult(envelope, build.status.drainNotices(), false);
  } catch (error) {
    if (error instanceof ToolError) {
      // §6.9：错误时 isError，正文仍携带结构化 envelope。
      return toCallResult(error.envelope, build.status.drainNotices(), true);
    }
    return toCallResult(
      {
        action: params.action,
        workspaceId: build.runtime.workspaceId,
        layer: params.layer ?? null,
        revision: null,
        fileOrRecordId: null,
        readBackVerified: false,
        durability: null,
        needsConfirmation: false,
        outcome: "error",
        error: String(error),
      },
      build.status.drainNotices(),
      true,
    );
  }
}

/** 组装 MCP server（stdio 连接由 main 负责；测试可直接拿 server 实例）。 */
export function createWorkspaceMemoryServer(options: McpServerOptions = {}): Server {
  const env = options.env ?? process.env;
  const server = new Server(
    { name: EXTENSION_NAME, version: EXTENSION_VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: WORKSPACE_MEMORY_TOOL_NAME,
        description: CC_TOOL_DESCRIPTION,
        // typebox 的 Type.Object 产物即标准 JSON Schema（type:"object"＋
        // properties＋required），symbol 键在序列化时自然剥离。
        inputSchema: EXTENDED_TOOL_PARAMETERS as unknown as {
          type: "object";
          [key: string]: unknown;
        },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    handleToolCall(server, env, request.params.name, request.params.arguments ?? {}),
  );
  return server;
}

async function main(): Promise<void> {
  const server = createWorkspaceMemoryServer();
  server.onclose = () => process.exit(0);
  await server.connect(new StdioServerTransport());
}

// 仅作为进程直接入口时连接 stdio（import 零副作用——沙箱铁律执法点）。
if (isDirectEntry(import.meta.url)) {
  main().catch((error) => {
    emitStderr(`path-memory mcp-server fatal: ${String(error)}`);
    process.exit(1);
  });
}
