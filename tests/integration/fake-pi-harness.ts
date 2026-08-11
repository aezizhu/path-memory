/**
 * 进程内 Pi ExtensionAPI／ExtensionContext 假实现（Phase 6 集成测试）。
 *
 * 只实现适配器实际使用的面：on／registerTool／registerCommand／
 * sendMessage 与 ctx.{cwd,mode,hasUI,ui,isProjectTrusted}。事件按
 * Pi 语义顺序派发（session_start → before_agent_start → session_shutdown）。
 * 真实 Pi 进程行为由 pi-sandbox-smoke.test.ts 复验。
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  SessionStartEvent,
  SessionShutdownEvent,
  ToolDefinition,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";

type AnyHandler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;

export interface FakeUiScript {
  /** confirm 应答队列（缺省 true）。 */
  confirms?: boolean[];
  /** input 应答队列（缺省回显 placeholder）。 */
  inputs?: Array<string | undefined>;
  /** select 应答队列（缺省第一项）。 */
  selects?: Array<string | undefined>;
  /** editor 应答队列（缺省原文）。 */
  editors?: Array<string | undefined>;
}

export interface FakeCtxOptions {
  cwd: string;
  mode?: "tui" | "rpc" | "json" | "print";
  ui?: FakeUiScript;
}

export interface FakeCtxRecord {
  readonly statusUpdates: Array<{ key: string; text: string | undefined }>;
  readonly notifications: Array<{ message: string; type: string }>;
  readonly confirmRequests: Array<{ title: string; message: string }>;
}

export function makeFakeCtx(options: FakeCtxOptions): {
  ctx: ExtensionContext;
  record: FakeCtxRecord;
} {
  const mode = options.mode ?? "tui";
  const hasUI = mode === "tui" || mode === "rpc";
  const script = options.ui ?? {};
  const record: FakeCtxRecord = {
    statusUpdates: [],
    notifications: [],
    confirmRequests: [],
  };
  const ui = {
    async confirm(title: string, message: string): Promise<boolean> {
      record.confirmRequests.push({ title, message });
      if (!hasUI) throw new Error("confirm called without UI");
      return script.confirms?.shift() ?? true;
    },
    async input(_title: string, placeholder?: string): Promise<string | undefined> {
      if (script.inputs && script.inputs.length > 0) return script.inputs.shift();
      return placeholder;
    },
    async select(_title: string, items: string[]): Promise<string | undefined> {
      if (script.selects && script.selects.length > 0) return script.selects.shift();
      return items[0];
    },
    async editor(_title: string, prefill?: string): Promise<string | undefined> {
      if (script.editors && script.editors.length > 0) return script.editors.shift();
      return prefill;
    },
    notify(message: string, type: "info" | "warning" | "error" = "info"): void {
      record.notifications.push({ message, type });
    },
    setStatus(key: string, text: string | undefined): void {
      record.statusUpdates.push({ key, text });
    },
    setWorkingMessage(): void {},
    setWidget(): void {},
  };
  const ctx = {
    ui,
    mode,
    hasUI,
    cwd: options.cwd,
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getSystemPrompt: () => "BASE",
    // ExtensionCommandContext 面（命令测试用最小集）。
    waitForIdle: async () => {},
    reload: async () => {},
  } as unknown as ExtensionContext;
  return { ctx, record };
}

/** 捕获注册面的 Fake ExtensionAPI。 */
export class FakePi {
  readonly handlers = new Map<string, AnyHandler[]>();
  readonly tools: Map<string, ToolDefinition> = new Map();
  readonly commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  readonly sentMessages: Array<{ customType: string; content: string }> = [];

  readonly api: ExtensionAPI = {
    on: (event: string, handler: AnyHandler) => {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
    },
    registerTool: (tool: ToolDefinition) => {
      this.tools.set(tool.name, tool);
    },
    registerCommand: (name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) => {
      this.commands.set(name, options);
    },
    sendMessage: (message: { customType: string; content: string }) => {
      this.sentMessages.push({ customType: message.customType, content: message.content });
    },
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    sendUserMessage: () => {},
    appendEntry: () => {},
    setSessionName: () => {},
    getSessionName: () => undefined,
    setLabel: () => {},
    exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
    getActiveTools: () => [...this.tools.keys()],
    getAllTools: () => [],
    setActiveTools: () => {},
    getCommands: () => [],
    setModel: async () => false,
    getThinkingLevel: () => "off",
    setThinkingLevel: () => {},
    registerProvider: () => {},
    unregisterProvider: () => {},
    events: { on: () => () => {}, emit: () => {} },
  } as unknown as ExtensionAPI;

  async emitSessionStart(ctx: ExtensionContext, reason: SessionStartEvent["reason"]): Promise<void> {
    const event: SessionStartEvent = { type: "session_start", reason };
    for (const handler of this.handlers.get("session_start") ?? []) {
      await handler(event, ctx);
    }
  }

  async emitBeforeAgentStart(
    ctx: ExtensionContext,
    prompt: string,
    systemPrompt = "BASE-SYSTEM-PROMPT",
  ): Promise<string> {
    let chained = systemPrompt;
    const event: BeforeAgentStartEvent = {
      type: "before_agent_start",
      prompt,
      systemPrompt: chained,
      systemPromptOptions: {} as BeforeAgentStartEvent["systemPromptOptions"],
    };
    for (const handler of this.handlers.get("before_agent_start") ?? []) {
      const result = (await handler({ ...event, systemPrompt: chained }, ctx)) as
        | BeforeAgentStartEventResult
        | undefined;
      if (result?.systemPrompt) chained = result.systemPrompt;
    }
    return chained;
  }

  async emitSessionShutdown(
    ctx: ExtensionContext,
    reason: SessionShutdownEvent["reason"],
  ): Promise<void> {
    const event: SessionShutdownEvent = { type: "session_shutdown", reason };
    for (const handler of this.handlers.get("session_shutdown") ?? []) {
      await handler(event, ctx);
    }
  }

  /** 执行工具动作；成功返回 envelope 文本，失败抛出（isError 语义）。 */
  async callTool(name: string, params: Record<string, unknown>, ctx: ExtensionContext): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`tool not registered: ${name}`);
    const result = await tool.execute("call-1", params as never, undefined, undefined, ctx);
    const first = result.content[0];
    return first && first.type === "text" ? first.text : "";
  }

  async runCommand(name: string, args: string, ctx: ExtensionContext): Promise<void> {
    const command = this.commands.get(name);
    if (!command) throw new Error(`command not registered: ${name}`);
    await command.handler(args, ctx as ExtensionCommandContext);
  }
}
