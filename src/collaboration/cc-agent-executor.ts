/**
 * Claude Code 子进程执行器（AgentExecutorPort 的 CC 宿主实现；CC adapter
 * 计划 §cc-agent-executor，CC-4）。镜像 pi-agent-executor（复用其
 * EventQueue），调用形态：
 *
 *   claude -p --output-format stream-json --verbose \
 *     --allowedTools <cc-tool-names 映射＋mcp__workspace-memory__workspace_memory> \
 *     --settings <每次生成的 0600 子设置文件> "<HANDOFF_CHILD_INSTRUCTION>"
 *
 * - cwd＝目标 workspace root；env 沿用 PI_WSM_* 跨宿主线协议（§10.3——
 *   Pi→CC 与 CC→Pi handoff 互通，argv 不携带任务正文）；
 * - 子设置文件落 handoff artifacts 目录（目录 0700／文件 0600），以绝对
 *   路径接线本插件的 4 个 hook 与 workspace-memory MCP server：子进程无论
 *   是否安装过插件，都带上任务包注入（SessionStart）、绑定校验与边界
 *   守卫（PreToolUse）、记忆工具面（MCP）；
 * - stdout 按 stream-json NDJSON 逐行映射（parseStreamJsonLine）：
 *   assistant→message＋usage＋stop；user tool_result→tool-result（经
 *   tool_use id→name 表）；result→最终 message＋usage＋stop(subtype)；
 *   close→exit（恒为最后事件）；非 JSON／未知类型行忽略；
 * - stderr 原样透传（workspace-mismatch 标记的载体：CC 子进程以 stderr
 *   标记替代退出码 86，broker 两者都认）；
 * - spawn 失败（可执行缺失、设置文件写不出）reject → failed(spawn-error)；
 * - kill()：SIGTERM → killGraceMs → SIGKILL（§10.5）。
 *
 * command／buildArgs／buildSettings 可注入（测试以 node fixture 模拟
 * claude stream-json 子进程；不确定的 CC 行为经注入点隔离，不猜）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentExecutionEvent,
  AgentExecutionHandle,
  AgentExecutorPort,
  AgentSpawnSpec,
} from "../core/ports/agent-executor-port.js";
import { memoryLayout } from "../storage/markdown/memory-layout.js";
import { toCcAllowedTools } from "../adapters/claude-code/cc-tool-names.js";
import { ENV_EXPECTED_WORKSPACE, ENV_HANDOFF_ID } from "./handoff-protocol.js";
import { EventQueue } from "./pi-agent-executor.js";

/** 每次 spawn 生成的子设置文件名（handoff artifacts 目录内，0600）。 */
export const CC_CHILD_SETTINGS_FILENAME = "child-settings.json";

// ── stream-json 行解析 ─────────────────────────────────────────────────────

/**
 * 行间共享的解析状态：assistant tool_use 块登记 id→name，后续 user
 * tool_result 只携带 tool_use_id，经此表还原工具名。
 */
export interface StreamJsonParseState {
  readonly toolNames: Map<string, string>;
}

export function createStreamJsonParseState(): StreamJsonParseState {
  return { toolNames: new Map() };
}

interface StreamJsonContentBlock {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
  readonly tool_use_id?: unknown;
  readonly is_error?: unknown;
}

function contentBlocks(content: unknown): StreamJsonContentBlock[] {
  return Array.isArray(content)
    ? content.filter((b): b is StreamJsonContentBlock => typeof b === "object" && b !== null)
    : [];
}

function usageEvent(usage: unknown): AgentExecutionEvent | null {
  if (typeof usage !== "object" || usage === null) return null;
  const u = usage as { input_tokens?: unknown; output_tokens?: unknown };
  if (typeof u.input_tokens !== "number" || typeof u.output_tokens !== "number") return null;
  return { type: "usage", inputTokens: u.input_tokens, outputTokens: u.output_tokens };
}

/**
 * 单行 stream-json → 0..n 个执行事件（未知事件类型忽略；实测基线：
 * CC 2.1.227／2.1.228 `claude -p --output-format stream-json --verbose`）。
 */
export function parseStreamJsonLine(
  line: string,
  state: StreamJsonParseState,
): AgentExecutionEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const event = parsed as Record<string, unknown>;

  if (event.type === "assistant") {
    const message = event.message as
      | { role?: unknown; content?: unknown; usage?: unknown; stop_reason?: unknown }
      | undefined;
    if (!message || message.role !== "assistant") return [];
    const out: AgentExecutionEvent[] = [];
    const texts: string[] = [];
    for (const block of contentBlocks(message.content)) {
      if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        state.toolNames.set(block.id, block.name);
      }
    }
    const text = texts.join("\n");
    if (text.length > 0) out.push({ type: "message", text });
    const usage = usageEvent(message.usage);
    if (usage) out.push(usage);
    if (typeof message.stop_reason === "string") out.push({ type: "stop", reason: message.stop_reason });
    return out;
  }

  if (event.type === "user") {
    const message = event.message as { content?: unknown } | undefined;
    const out: AgentExecutionEvent[] = [];
    for (const block of contentBlocks(message?.content)) {
      if (block.type !== "tool_result") continue;
      const toolName =
        typeof block.tool_use_id === "string"
          ? (state.toolNames.get(block.tool_use_id) ?? "unknown")
          : "unknown";
      out.push({ type: "tool-result", toolName, isError: block.is_error === true });
    }
    return out;
  }

  if (event.type === "result") {
    // 终局事件：result 正文＝最终回复全文（与最后一条 assistant 文本一致，
    // 重复无害——report-back 抽取从最后一条消息倒序找 fence），usage 为
    // 权威累计值，subtype（success／error_*）作为终局 stop reason。
    const out: AgentExecutionEvent[] = [];
    if (typeof event.result === "string" && event.result.length > 0) {
      out.push({ type: "message", text: event.result });
    }
    const usage = usageEvent(event.usage);
    if (usage) out.push(usage);
    if (typeof event.subtype === "string") out.push({ type: "stop", reason: event.subtype });
    return out;
  }

  // system(init)／stream_event 等其余类型：无执行语义，忽略。
  return [];
}

// ── 子设置文件（hooks＋MCP 接线） ──────────────────────────────────────────

/**
 * 从模块位置向上定位插件根（含 .claude-plugin/plugin.json 的目录）。
 * src/（tsx 直跑）与 dist/src/（纯 node 产物）两种布局都收敛到仓库根。
 */
export function findCcPluginRoot(
  startDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".claude-plugin", "plugin.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`cc-agent-executor：未找到插件根（.claude-plugin/plugin.json），起点 ${startDir}`);
    }
    dir = parent;
  }
}

/**
 * 子设置 JSON（hooks＋mcpServers，绝对路径；与 hooks/hooks.json、.mcp.json
 * 同构——那两处用 ${CLAUDE_PLUGIN_ROOT}，此处子进程未必装了插件，改为
 * 绝对路径直连 dist 产物）。timeout 与插件清单一致。
 */
export function buildCcChildSettingsJson(pluginRoot: string): string {
  const distCc = path.join(pluginRoot, "dist", "src", "adapters", "claude-code");
  const hookEntry = (script: string, timeout: number): unknown => ({
    hooks: [
      {
        type: "command",
        command: `node "${path.join(distCc, "hooks", script)}"`,
        timeout,
      },
    ],
  });
  const settings = {
    hooks: {
      SessionStart: [hookEntry("session-start.js", 60)],
      UserPromptSubmit: [hookEntry("user-prompt-submit.js", 30)],
      PreToolUse: [hookEntry("pre-tool-use.js", 30)],
      SessionEnd: [hookEntry("session-end.js", 30)],
    },
    mcpServers: {
      "workspace-memory": {
        command: "node",
        args: [path.join(distCc, "mcp-server.js")],
      },
    },
  };
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/** §10.3 argv 固定形态（导出供测试直接断言；任务正文不进 argv）。 */
export function defaultCcArgs(spec: AgentSpawnSpec, settingsFile: string): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--allowedTools",
    toCcAllowedTools(spec.allowedTools).join(","),
    "--settings",
    settingsFile,
    spec.instruction,
  ];
}

export interface CcAgentExecutorOptions {
  /** 中央存储根（子设置文件落 handoff artifacts 目录的定位依据）。 */
  readonly storageRoot: string;
  /** 子进程可执行（默认 "claude"；测试注入 node fixture）。 */
  readonly command?: string;
  /** argv 构造（默认 defaultCcArgs；测试注入 fixture 参数）。 */
  readonly buildArgs?: (spec: AgentSpawnSpec, settingsFile: string) => string[];
  /** 子设置正文构造（默认 buildCcChildSettingsJson(pluginRoot)；可注入）。 */
  readonly buildSettings?: (spec: AgentSpawnSpec) => string;
  /** 插件根（默认从模块位置向上探测）。 */
  readonly pluginRoot?: string;
  /** SIGTERM 后的有限等待，超时 SIGKILL。 */
  readonly killGraceMs?: number;
}

export class CcAgentExecutor implements AgentExecutorPort {
  private readonly storageRoot: string;
  private readonly command: string;
  private readonly buildArgs: (spec: AgentSpawnSpec, settingsFile: string) => string[];
  private readonly buildSettings: (spec: AgentSpawnSpec) => string;
  private readonly pluginRoot: string | null;
  private readonly killGraceMs: number;

  constructor(options: CcAgentExecutorOptions) {
    this.storageRoot = options.storageRoot;
    this.command = options.command ?? "claude";
    this.buildArgs = options.buildArgs ?? defaultCcArgs;
    this.pluginRoot = options.pluginRoot ?? null;
    this.buildSettings =
      options.buildSettings ??
      (() => buildCcChildSettingsJson(this.pluginRoot ?? findCcPluginRoot()));
    this.killGraceMs = options.killGraceMs ?? 5_000;
  }

  /**
   * 子设置文件写入（0600；目录 0700）。定位依赖 spec.env 的线协议元数据
   * （broker 恒设 PI_WSM_HANDOFF_ID／PI_WSM_EXPECTED_WORKSPACE）；缺失即
   * 抛错 → spawn reject → failed(spawn-error)（fail closed，不落备用路径）。
   */
  private writeChildSettingsFile(spec: AgentSpawnSpec): string {
    const handoffId = spec.env[ENV_HANDOFF_ID];
    const toWorkspaceId = spec.env[ENV_EXPECTED_WORKSPACE];
    if (!handoffId || !toWorkspaceId) {
      throw new Error(
        `cc-agent-executor：spawn env 缺少线协议元数据（${ENV_HANDOFF_ID}／${ENV_EXPECTED_WORKSPACE}），无法定位子设置文件目录`,
      );
    }
    const dir = path.join(
      memoryLayout(this.storageRoot).workspaceHandoffArtifactsDir(toWorkspaceId),
      handoffId,
    );
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, CC_CHILD_SETTINGS_FILENAME);
    // 先删后写：确保 mode 0600 对既有文件同样生效（同 writeTaskPrompt）。
    fs.rmSync(filePath, { force: true });
    fs.writeFileSync(filePath, this.buildSettings(spec), { mode: 0o600 });
    return filePath;
  }

  async spawn(spec: AgentSpawnSpec): Promise<AgentExecutionHandle> {
    const settingsFile = this.writeChildSettingsFile(spec);
    const child = spawn(this.command, this.buildArgs(spec, settingsFile), {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    // spawn 成功／失败判定：'spawn' 事件 vs 'error' 事件（§10.6 spawn-error）。
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (error) => reject(error));
    });

    const queue = new EventQueue();
    const parseState = createStreamJsonParseState();
    let exited = false;
    let exitResolvers: Array<() => void> = [];

    let stdoutBuffer = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      for (;;) {
        const newline = stdoutBuffer.indexOf("\n");
        if (newline < 0) break;
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.length === 0) continue;
        for (const event of parseStreamJsonLine(line, parseState)) queue.push(event);
      }
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      queue.push({ type: "stderr", chunk });
    });
    // spawn 后的运行期错误（如 EPIPE）：不再 reject，作为 stderr 证据透传。
    child.on("error", (error) => {
      queue.push({ type: "stderr", chunk: `spawn runtime error: ${String(error)}\n` });
    });
    child.on("close", (code) => {
      // 残余不完整行按单行 flush（防丢最后一行无换行输出）。
      const tail = stdoutBuffer.trim();
      if (tail.length > 0) for (const event of parseStreamJsonLine(tail, parseState)) queue.push(event);
      queue.push({ type: "exit", exitCode: code });
      queue.close();
      exited = true;
      for (const resolve of exitResolvers) resolve();
      exitResolvers = [];
    });

    const waitExit = (timeoutMs: number): Promise<boolean> =>
      new Promise((resolve) => {
        if (exited) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
        exitResolvers.push(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });

    const kill = async (): Promise<void> => {
      if (exited) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // 已退出的进程 kill 抛错可忽略。
      }
      const terminated = await waitExit(this.killGraceMs);
      if (!terminated) {
        try {
          child.kill("SIGKILL");
        } catch {
          // 同上。
        }
        await waitExit(this.killGraceMs);
      }
    };

    if (spec.abortSignal) {
      if (spec.abortSignal.aborted) void kill();
      else spec.abortSignal.addEventListener("abort", () => void kill(), { once: true });
    }

    return { pid: child.pid ?? -1, events: queue.iterate(), kill };
  }
}
