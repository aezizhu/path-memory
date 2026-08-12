/**
 * MCP stdio 测试客户端（CC-3 Exit Gate：MCP stdio 集成测试）。
 *
 * 与被测 server 的连接方式＝生产同路径：spawn dist 产物的纯 node 进程，
 * stdin/stdout 走 newline-delimited JSON-RPC（StdioServerTransport 线协议）。
 * 沙箱铁律沿用 cc-harness：环境由调用方以 sandboxEnv 提供。
 */
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { SOURCE_ROOT } from "./cc-harness.js";

export const MCP_SERVER_BIN = path.join(
  SOURCE_ROOT,
  "dist",
  "src",
  "adapters",
  "claude-code",
  "mcp-server.js",
);

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export interface McpToolCallResult {
  readonly isError?: boolean;
  readonly content: Array<{ type: string; text?: string }>;
}

export class McpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private nextId = 1;
  stderr = "";

  constructor(env: NodeJS.ProcessEnv, cwd: string) {
    this.child = spawn(process.execPath, [MCP_SERVER_BIN], {
      env,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.onData(String(chunk)));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += String(chunk);
    });
    this.child.on("close", () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`mcp server exited early; stderr: ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 0) this.route(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private route(line: string): void {
    let message: { id?: number; result?: unknown; error?: { code: number; message: string } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return; // 非 JSON 行按噪音跳过（断言层会因超时暴露问题）。
    }
    if (typeof message.id !== "number") return; // notification/request from server
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(`jsonrpc error ${message.error.code}: ${message.error.message}`));
    } else {
      entry.resolve(message.result);
    }
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp request timeout: ${method}; stderr: ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload);
    });
  }

  notify(method: string, params: unknown = {}): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  /** initialize 握手（协议版本由 server 端协商回填）。 */
  async initialize(): Promise<unknown> {
    const result = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "path-memory-cc-test", version: "0.0.0" },
    });
    this.notify("notifications/initialized");
    return result;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    return (await this.request("tools/call", { name, arguments: args })) as McpToolCallResult;
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 2_000);
      this.child.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** tools/call 返回体的首个 text content 解析为 envelope JSON。 */
export function parseEnvelope(result: McpToolCallResult): Record<string, unknown> {
  const text = result.content.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text) as Record<string, unknown>;
}
