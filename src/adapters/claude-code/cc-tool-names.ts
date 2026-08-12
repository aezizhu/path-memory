/**
 * host-neutral 工具名 ↔ Claude Code 工具名映射（CC adapter 计划 §文件树
 * cc-tool-names；CC-4 实现）。
 *
 * 两个消费面：
 * - CcAgentExecutor 的 `--allowedTools` 构造：handoff envelope 携带的
 *   host-neutral 工具名（read/grep/find/ls/write/edit/bash，§10.3）翻译为
 *   CC 内建工具名（read→Read、grep→Grep、find/ls→Glob、write→Write、
 *   edit→Edit+MultiEdit+NotebookEdit、bash→Bash），未知名一律不授予
 *   （fail closed：绝不把翻译不了的名字原样透传成授权）；
 * - PreToolUse 子进程守卫的类别判定：CC 工具名归入 read／write／bash
 *   三个边界类别（data-boundary.ts 的三种判定函数一一对应）。
 *
 * workspace_memory 经 MCP 呈现为 `mcp__workspace-memory__workspace_memory`
 * （.mcp.json 的 server 名固定为 workspace-memory）；子进程 allowlist 恒
 * 追加该工具——任务包注入与 report-back 依赖目标侧记忆面可达（计划
 * §cc-agent-executor），其写面仍受治理与绑定校验约束。
 */
import { WORKSPACE_MEMORY_TOOL_NAME } from "../shared/memory-actions.js";

/** MCP 面的完整工具名（`mcp__<server>__<tool>`；server 名见 .mcp.json）。 */
export const WORKSPACE_MEMORY_MCP_TOOL_NAME = `mcp__workspace-memory__${WORKSPACE_MEMORY_TOOL_NAME}`;

/** host-neutral → CC 工具名（一对多：edit 覆盖 CC 的三个编辑工具）。 */
export const HOST_NEUTRAL_TO_CC_TOOLS: Readonly<Record<string, readonly string[]>> = {
  read: ["Read"],
  grep: ["Grep"],
  find: ["Glob"],
  // CC 2.1.x 无独立 ls 工具：目录枚举面由 Glob 承接（只读等价子集）。
  ls: ["Glob"],
  write: ["Write"],
  edit: ["Edit", "MultiEdit", "NotebookEdit"],
  bash: ["Bash"],
  [WORKSPACE_MEMORY_TOOL_NAME]: [WORKSPACE_MEMORY_MCP_TOOL_NAME],
};

/**
 * envelope.allowedTools（host-neutral）→ CC `--allowedTools` 列表。
 * 去重保序；未知名跳过（fail closed）；恒追加 workspace-memory MCP 工具。
 */
export function toCcAllowedTools(allowedTools: readonly string[]): string[] {
  const out: string[] = [];
  const push = (name: string): void => {
    if (!out.includes(name)) out.push(name);
  };
  for (const tool of allowedTools) {
    for (const ccName of HOST_NEUTRAL_TO_CC_TOOLS[tool] ?? []) push(ccName);
  }
  push(WORKSPACE_MEMORY_MCP_TOOL_NAME);
  return out;
}

/** PreToolUse 守卫的边界类别（other＝无边界语义，不表态）。 */
export type CcToolCategory = "read" | "write" | "bash" | "memory" | "other";

const CC_READ_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);
const CC_WRITE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** CC 工具名 → 边界类别（workspace_memory 的裸名／MCP 名归 memory）。 */
export function ccToolCategory(toolName: string): CcToolCategory {
  if (CC_READ_TOOLS.has(toolName)) return "read";
  if (CC_WRITE_TOOLS.has(toolName)) return "write";
  if (toolName === "Bash") return "bash";
  if (
    toolName === WORKSPACE_MEMORY_TOOL_NAME ||
    (toolName.startsWith("mcp__") && toolName.endsWith(`__${WORKSPACE_MEMORY_TOOL_NAME}`))
  ) {
    return "memory";
  }
  return "other";
}
