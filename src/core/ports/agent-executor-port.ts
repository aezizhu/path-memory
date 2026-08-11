/**
 * AgentExecutorPort（02-架构方案 §10.3 执行方式）。
 *
 * Handoff Broker 通过本接口启动并观察目标 workspace 的宿主子进程
 * （Pi 实现为 `pi --mode json -p --no-session --tools <allowlist>`）。
 * 核心只依赖事件抽象，不接触宿主 NDJSON 细节。
 */

/** 子进程启动规格（任务正文经 0600 临时文件传递，argv 不携带正文）。 */
export interface AgentSpawnSpec {
  /** 目标 workspace root（子进程 cwd）。 */
  readonly cwd: string;
  /** 传给子进程的元数据环境变量（PI_WSM_HANDOFF_ID 等，§10.3）。 */
  readonly env: Readonly<Record<string, string>>;
  /** 工具 allowlist（默认只读集，writeGrant 才扩写）。 */
  readonly allowedTools: readonly string[];
  /** 注入子会话的指令行（非任务正文本体）。 */
  readonly instruction: string;
  readonly timeoutMs: number;
  /** Ctrl+C／取消传播：先 SIGTERM，有限等待后 SIGKILL（§10.5）。 */
  readonly abortSignal?: AbortSignal;
}

/** broker 消费的子进程事件流（§10.3：message_end、tool results、stop reason、usage、stderr、exit code）。 */
export type AgentExecutionEvent =
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "tool-result"; readonly toolName: string; readonly isError: boolean }
  | { readonly type: "stop"; readonly reason: string }
  | {
      readonly type: "usage";
      readonly inputTokens: number;
      readonly outputTokens: number;
    }
  | { readonly type: "stderr"; readonly chunk: string }
  | { readonly type: "exit"; readonly exitCode: number | null };

export interface AgentExecutionHandle {
  readonly pid: number;
  /** 事件流；`exit` 恒为最后一个事件。 */
  readonly events: AsyncIterable<AgentExecutionEvent>;
  /** 主动终止（SIGTERM → 有限等待 → SIGKILL）。 */
  kill(): Promise<void>;
}

export interface AgentExecutorPort {
  /** spawn 失败（可执行缺失、fork 失败）必须 reject——对应 failed(spawn-error)。 */
  spawn(spec: AgentSpawnSpec): Promise<AgentExecutionHandle>;
}
