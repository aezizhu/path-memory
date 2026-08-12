/**
 * Pi 子进程执行器（AgentExecutorPort 的真实实现；02-架构方案 §10.3，
 * 03-完整开发计划 Phase 4 调用形态）。
 *
 * 调用形态（参考 Pi 官方 subagent 示例；argv 不携带任务正文）：
 *   pi --mode json -p --no-session --tools <allowlist> "<固定提示语>"
 *
 * - stdout 按 NDJSON 逐行解析为 AgentExecutionEvent（message_end／
 *   tool_execution_end／usage／stop reason）；非 JSON 行忽略；
 * - stderr 原样透传（诊断附件与 workspace-mismatch 标记的载体）；
 * - kill()：SIGTERM → 有限等待（killGraceMs）→ SIGKILL（§10.5）；
 * - spawn 失败（可执行缺失、fork 失败）reject → broker 记 failed(spawn-error)。
 *
 * 测试可注入 command／buildArgs 以 node fixture 模拟 pi json 子进程；
 * 生产缺省即 §10.3 的 pi 调用形态。
 */
import { spawn } from "node:child_process";
import type {
  AgentExecutionEvent,
  AgentExecutionHandle,
  AgentExecutorPort,
  AgentSpawnSpec,
} from "../core/ports/agent-executor-port.js";

export interface PiAgentExecutorOptions {
  /** 子进程可执行（默认 "pi"；测试注入 node fixture）。 */
  readonly command?: string;
  /** argv 构造（默认 §10.3 固定形态；测试注入 fixture 参数）。 */
  readonly buildArgs?: (spec: AgentSpawnSpec) => string[];
  /** SIGTERM 后的有限等待，超时 SIGKILL。 */
  readonly killGraceMs?: number;
}

/**
 * 简单异步事件队列（producer 推入，consumer 以 for-await 消费）。
 * 导出供 cc-agent-executor 复用（CC-4：两个宿主执行器共用同一事件管道）。
 */
export class EventQueue {
  private readonly items: AgentExecutionEvent[] = [];
  private resolver: (() => void) | null = null;
  private closed = false;

  push(event: AgentExecutionEvent): void {
    if (this.closed) return;
    this.items.push(event);
    this.resolver?.();
    this.resolver = null;
  }

  close(): void {
    this.closed = true;
    this.resolver?.();
    this.resolver = null;
  }

  async *iterate(): AsyncGenerator<AgentExecutionEvent> {
    for (;;) {
      while (this.items.length > 0) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.resolver = resolve;
      });
    }
  }
}

/** 单行 NDJSON → 0..n 个执行事件（未知事件类型忽略）。 */
export function parseJsonModeLine(line: string): AgentExecutionEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const event = parsed as Record<string, unknown>;
  if (event.type === "message_end") {
    const message = event.message as
      | {
          role?: unknown;
          content?: unknown;
          usage?: { input?: unknown; output?: unknown };
          stopReason?: unknown;
        }
      | undefined;
    if (!message || message.role !== "assistant") return [];
    const out: AgentExecutionEvent[] = [];
    const text = Array.isArray(message.content)
      ? message.content
          .filter(
            (b): b is { type: string; text: string } =>
              typeof b === "object" &&
              b !== null &&
              (b as { type?: unknown }).type === "text" &&
              typeof (b as { text?: unknown }).text === "string",
          )
          .map((b) => b.text)
          .join("\n")
      : "";
    if (text.length > 0) out.push({ type: "message", text });
    const usage = message.usage;
    if (usage && typeof usage.input === "number" && typeof usage.output === "number") {
      out.push({ type: "usage", inputTokens: usage.input, outputTokens: usage.output });
    }
    if (typeof message.stopReason === "string") {
      out.push({ type: "stop", reason: message.stopReason });
    }
    return out;
  }
  if (event.type === "tool_execution_end") {
    const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
    const isError = event.isError === true;
    return [{ type: "tool-result", toolName, isError }];
  }
  return [];
}

export class PiAgentExecutor implements AgentExecutorPort {
  private readonly command: string;
  private readonly buildArgs: (spec: AgentSpawnSpec) => string[];
  private readonly killGraceMs: number;

  constructor(options: PiAgentExecutorOptions = {}) {
    this.command = options.command ?? "pi";
    this.buildArgs =
      options.buildArgs ??
      ((spec) => [
        "--mode",
        "json",
        "-p",
        "--no-session",
        "--tools",
        spec.allowedTools.join(","),
        spec.instruction,
      ]);
    this.killGraceMs = options.killGraceMs ?? 5_000;
  }

  async spawn(spec: AgentSpawnSpec): Promise<AgentExecutionHandle> {
    const child = spawn(this.command, this.buildArgs(spec), {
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
        for (const event of parseJsonModeLine(line)) queue.push(event);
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
      if (tail.length > 0) for (const event of parseJsonModeLine(tail)) queue.push(event);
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
