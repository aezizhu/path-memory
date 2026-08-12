/**
 * Claude Code hook 进程 stdin／stdout 协议（CC adapter 计划 §文件树）。
 *
 * 事实基线：本机 Claude Code 2.1.227／2.1.228 二进制静态提取——
 * - hook stdin＝单个 JSON 对象：公共字段 session_id／transcript_path／
 *   cwd／permission_mode／hook_event_name，加事件专属字段
 *   （SessionStart.source、UserPromptSubmit.prompt、SessionEnd.reason、
 *   PreToolUse.tool_name+tool_input+tool_use_id）；
 * - statusline stdin＝独立 schema（workspace.current_dir／model.display_name）；
 * - hook stdout＝可选单个 JSON 对象：上下文注入走
 *   `hookSpecificOutput.{hookEventName, additionalContext}`，权限决策走
 *   `hookSpecificOutput.{permissionDecision, permissionDecisionReason}`
 *   （allow|deny|ask）；公共字段 continue／stopReason／systemMessage；
 * - exit code：0＝成功（stdout JSON 生效）；2＝blocking error（stderr 反馈
 *   给 CC）；其余非零＝non-blocking error。
 *
 * 输出一律经 fs.writeSync 同步落管道——hook 进程随后 process.exit，
 * 不能依赖异步 stdout flush。
 */
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

// ── stdin 类型 ─────────────────────────────────────────────────────────────

/** 全部 hook 事件共享的公共 stdin 字段（字段缺失按 fail-safe 处理）。 */
export interface CcHookInputBase {
  readonly session_id?: string;
  readonly transcript_path?: string;
  readonly cwd?: string;
  readonly hook_event_name?: string;
  /** default／acceptEdits／plan／bypassPermissions（CC-3 门控参考）。 */
  readonly permission_mode?: string;
}

/** SessionStart（source: startup|resume|clear|compact）。 */
export interface CcSessionStartInput extends CcHookInputBase {
  readonly source?: string;
}

export interface CcUserPromptSubmitInput extends CcHookInputBase {
  readonly prompt?: string;
}

/** PreToolUse（CC-2 仅注册占位；CC-3 填充守卫与高危门控）。 */
export interface CcPreToolUseInput extends CcHookInputBase {
  readonly tool_name?: string;
  readonly tool_input?: Record<string, unknown>;
  readonly tool_use_id?: string;
}

export interface CcSessionEndInput extends CcHookInputBase {
  readonly reason?: string;
}

/** statusline stdin（与 hook 不同 schema；只取本 adapter 用到的字段）。 */
export interface CcStatuslineInput {
  readonly session_id?: string;
  readonly cwd?: string;
  readonly workspace?: {
    readonly current_dir?: string;
    readonly project_dir?: string;
  };
  readonly model?: {
    readonly id?: string;
    readonly display_name?: string;
  };
}

// ── exit code ─────────────────────────────────────────────────────────────

/** 成功（stdout JSON 被 CC 处理）。 */
export const EXIT_OK = 0;
/** blocking error（stderr 反馈给 CC；SessionStart 配合 continue:false 中止）。 */
export const EXIT_BLOCKING_ERROR = 2;

// ── stdin 读取 ─────────────────────────────────────────────────────────────

/**
 * 读取 stdin 全量并解析 JSON。任何异常（无输入／超时／解析失败）返回
 * null——hook 必须 fail-safe，绝不因输入畸形阻断 CC 会话。
 */
export async function readStdinJson(
  stream: NodeJS.ReadableStream = process.stdin,
  timeoutMs = 5_000,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  const finished = new Promise<void>((resolve) => {
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on("end", () => resolve());
    stream.on("error", () => resolve());
  });
  const timer = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    // 定时器不得拖住进程退出。
    if (typeof t.unref === "function") t.unref();
  });
  await Promise.race([finished, timer]);
  try {
    const text = Buffer.concat(chunks).toString("utf-8").trim();
    return text.length > 0 ? (JSON.parse(text) as unknown) : null;
  } catch {
    return null;
  }
}

/** 宽松成形：非对象输入折叠为空对象（各字段全 optional，调用方逐项兜底）。 */
export function asHookInput<T extends object>(raw: unknown): Partial<T> {
  return typeof raw === "object" && raw !== null ? (raw as Partial<T>) : {};
}

// ── stdout 输出 ────────────────────────────────────────────────────────────

/** hook 公共输出字段（全部可选；缺省即"不表态"）。 */
export interface CcHookCommonOutput {
  readonly continue?: boolean;
  readonly stopReason?: string;
  readonly suppressOutput?: boolean;
  readonly systemMessage?: string;
}

/** additionalContext 注入支持的事件（本 adapter 只用这两个）。 */
export type CcAdditionalContextEvent = "SessionStart" | "UserPromptSubmit";

export function additionalContextOutput(
  hookEventName: CcAdditionalContextEvent,
  additionalContext: string,
  common: CcHookCommonOutput = {},
): Record<string, unknown> {
  return {
    ...common,
    hookSpecificOutput: { hookEventName, additionalContext },
  };
}

export type CcPermissionDecision = "allow" | "deny" | "ask";

/** PreToolUse 权限决策输出（CC-3 高危门控用；schema 先行固定）。 */
export function permissionDecisionOutput(
  permissionDecision: CcPermissionDecision,
  permissionDecisionReason: string,
  common: CcHookCommonOutput = {},
): Record<string, unknown> {
  return {
    ...common,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason,
    },
  };
}

/** 单次同步写出 stdout JSON（进程随即 exit，不能等异步 flush）。 */
export function emitHookOutput(output: Record<string, unknown>): void {
  fs.writeSync(1, `${JSON.stringify(output)}\n`);
}

/** 同步写 stderr（exit 2 路径的反馈通道／协议标记）。 */
export function emitStderr(line: string): void {
  fs.writeSync(2, `${line}\n`);
}

/** statusline 专用：首行纯文本输出（非 JSON）。 */
export function emitStdoutLine(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

// ── 入口守卫 ───────────────────────────────────────────────────────────────

/**
 * 模块是否作为进程直接入口执行（`node dist/.../<x>.js`）。被 import 时
 * 恒为 false——这是沙箱铁律的执法点：hook／statusline／mcp-server 模块
 * 被测试或工具 import 绝不触发任何副作用（读 stdin、构建 runtime、写
 * 会话文件、process.exit）。缺了它，一次普通 import 就会以未消毒的
 * process.env 连上真实中央存储。
 */
export function isDirectEntry(
  moduleUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1) return false;
  try {
    if (pathToFileURL(argv1).href === moduleUrl) return true;
  } catch {
    // 继续 realpath 比较。
  }
  try {
    return (
      pathToFileURL(fs.realpathSync(argv1)).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(moduleUrl))).href
    );
  } catch {
    return false;
  }
}

/**
 * 直接入口时运行 main 并以其返回码退出；任何逃逸异常一律 EXIT_OK 兜底
 * （hook 异常绝不阻断 CC 会话）。import 场景零动作。
 */
export function runAsHookEntry(moduleUrl: string, main: () => Promise<number>): void {
  if (!isDirectEntry(moduleUrl)) return;
  main().then(
    (code) => process.exit(code),
    () => process.exit(EXIT_OK),
  );
}
