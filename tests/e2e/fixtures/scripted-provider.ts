/**
 * S9 E2E 测试专用「脚本化模型」扩展（仅沙箱加载，绝不生产安装）。
 *
 * 目的（03-完整开发计划 §9.5）：在无真实模型额度的环境里，让**真实 pi
 * 进程**跑完整 agent 回路（system prompt 注入 → 模型决策 → 工具执行 →
 * tool result 回流），模型侧由脚本决定性驱动：
 * - `pi.registerProvider("wsm-scripted", { streamSimple })` 注册进程内
 *   假 provider（无网络、无 key、无额度依赖）；
 * - 每次模型调用消费脚本（PI_WSM_E2E_SCRIPT 指向 JSON 步骤数组）中的
 *   下一步：发工具调用（toolCall）、按注入上下文作答（answerFromContext）
 *   或直接说话（say）；
 * - 每次请求的 systemPrompt／消息与每个 tool result 都以 NDJSON 落盘
 *   （PI_WSM_E2E_DUMP 前缀），供测试断言"真实注入面/真实工具面"。
 *
 * 这不是 mock 被测系统：被测扩展、工具、存储、治理全部真实执行；被脚本
 * 化的只有"模型的决策"，使 §9.5 的用户视角场景可决定性复现。
 */
import fs from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  Context,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SCRIPTED_PROVIDER = "wsm-scripted";
export const SCRIPTED_MODEL = "scripted-1";

/** 脚本步骤：每次模型被调用时按序消费一步。 */
export type ScriptStep =
  | { readonly kind: "say"; readonly text: string }
  | { readonly kind: "toolCall"; readonly name: string; readonly args: Record<string, unknown> }
  | {
      /** 若当前 systemPrompt 匹配 pattern（正则）则回答 CTX-HIT，否则 CTX-MISS。 */
      readonly kind: "answerFromContext";
      readonly pattern: string;
      readonly label: string;
    }
  | {
      /** 回答注入上下文中首个匹配 pattern 捕获组 1 的文本（如 workspace UUID）。 */
      readonly kind: "echoFromContext";
      readonly pattern: string;
      readonly label: string;
    };

let stepIndex = 0;
let callSeq = 0;

function loadScript(): ScriptStep[] {
  const scriptPath = process.env.PI_WSM_E2E_SCRIPT;
  if (!scriptPath) return [];
  try {
    return JSON.parse(fs.readFileSync(scriptPath, "utf-8")) as ScriptStep[];
  } catch {
    return [];
  }
}

function appendDump(suffix: string, record: unknown): void {
  const base = process.env.PI_WSM_E2E_DUMP;
  if (!base) return;
  fs.appendFileSync(`${base}.${suffix}`, `${JSON.stringify(record)}\n`);
}

function baseMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: SCRIPTED_PROVIDER,
    model: SCRIPTED_MODEL,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

/** 决定本次调用的产出（纯函数：脚本步 × 请求上下文）。 */
function decide(step: ScriptStep | undefined, context: Context): { text?: string; toolCall?: ToolCall } {
  if (!step) return { text: "SCRIPT-DONE" };
  switch (step.kind) {
    case "say":
      return { text: step.text };
    case "toolCall":
      return {
        toolCall: {
          type: "toolCall",
          id: `scripted-call-${++callSeq}`,
          name: step.name,
          arguments: step.args as Record<string, never>,
        },
      };
    case "answerFromContext": {
      const hit = new RegExp(step.pattern).test(context.systemPrompt ?? "");
      return { text: `${hit ? "CTX-HIT" : "CTX-MISS"}:${step.label}` };
    }
    case "echoFromContext": {
      const match = (context.systemPrompt ?? "").match(new RegExp(step.pattern));
      return { text: `CTX-ECHO:${step.label}=${match?.[1] ?? "<no-match>"}` };
    }
    default: {
      const exhaustive: never = step;
      return { text: `SCRIPT-INVALID:${JSON.stringify(exhaustive)}` };
    }
  }
}

export default function scriptedProvider(pi: ExtensionAPI): void {
  pi.registerProvider(SCRIPTED_PROVIDER, {
    name: "WSM Scripted (E2E fixture)",
    baseUrl: "http://scripted.invalid",
    apiKey: "scripted-dummy-key",
    api: "anthropic-messages",
    models: [
      {
        id: SCRIPTED_MODEL,
        name: "WSM Scripted Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 32_768,
      },
    ],
    streamSimple: (_model, context, _options) => {
      const stream = createAssistantMessageEventStream();
      const script = loadScript();
      const step = script[stepIndex];
      stepIndex += 1;
      // 每次请求的真实注入面留档（测试断言用）。
      appendDump("requests.ndjson", {
        call: stepIndex,
        systemPrompt: context.systemPrompt ?? "",
        lastMessage: context.messages[context.messages.length - 1] ?? null,
        toolNames: (context.tools ?? []).map((t) => t.name),
      });
      const decision = decide(step, context);
      const message = baseMessage();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (decision.toolCall) {
          message.content.push(decision.toolCall);
          message.stopReason = "toolUse";
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({
            type: "toolcall_end",
            contentIndex: 0,
            toolCall: decision.toolCall,
            partial: message,
          });
          stream.push({ type: "done", reason: "toolUse", message });
        } else {
          const text = decision.text ?? "SCRIPT-DONE";
          message.content.push({ type: "text", text });
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
          stream.push({ type: "done", reason: "stop", message });
        }
        stream.end(message);
      });
      return stream;
    },
  });

  // 工具执行结果留档：isError 与正文（§9.5 第 12/13 条断言需要）。
  pi.on("tool_result", async (event) => {
    appendDump("toolresults.ndjson", {
      toolName: event.toolName,
      isError: event.isError,
      content: event.content,
    });
  });

  // 最终助手文本留档（answerFromContext / echoFromContext 的判定证据）。
  pi.on("message_end", async (event) => {
    const message = event.message as { role?: string; content?: unknown };
    if (message.role !== "assistant") return;
    appendDump("assistant.ndjson", { content: message.content });
  });
}
