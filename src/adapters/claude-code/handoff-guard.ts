/**
 * Handoff 目标侧子进程守卫——CC 宿主部分（CC adapter 计划 §生命周期
 * PreToolUse (c)；CC-4 实现，与 adapters/pi/handoff-child.ts 对位）。
 *
 * 复用 data-boundary.ts 的三层边界第 1 层判定（AC-22）：CC 子进程的
 * Read／Grep／Glob／Write／Edit／MultiEdit／NotebookEdit／Bash 调用经
 * cc-tool-names 类别映射后走 decideChildRead／Write／Bash——与 Pi 子进程
 * 对同一路径字符串严格同判。被拒调用写 `handoff-path-denied` 审计
 * （审计失败仍拒绝，fail closed）。
 *
 * 绑定校验（工作项 11 的 CC 对位）在 pre-tool-use hook 主流程执行：
 * 失配＝审计＋stderr 标记＋continue:false＋exit 2（同 session-start；
 * PreToolUse 再执一次是纵深防御——SessionStart hook 被用户删除也不破防）。
 */
import {
  buildBoundary,
  decideChildBash,
  decideChildRead,
  decideChildWrite,
} from "../../collaboration/data-boundary.js";
import type { BoundaryDecision, HandoffBoundary } from "../../collaboration/data-boundary.js";
import type { HandoffChildEnv } from "../../collaboration/handoff-child-env.js";
import { effectiveAllowlist } from "../../collaboration/handoff-protocol.js";
import { HandoffStore } from "../../collaboration/handoff-store.js";
import { appendAuditLineSync } from "../../storage/registry/atomic-file.js";
import { registryLayout } from "../../storage/registry/registry-paths.js";
import type { WorkspaceMemoryRuntime } from "../shared/runtime.js";
import { ccToolCategory, toCcAllowedTools } from "./cc-tool-names.js";

/** 由 runtime＋子进程环境构造边界（对位 pi/handoff-child.boundaryFromRuntime）。 */
export function ccBoundaryFromRuntime(
  runtime: WorkspaceMemoryRuntime,
  child: HandoffChildEnv,
  env: NodeJS.ProcessEnv,
): HandoffBoundary {
  return buildBoundary({
    storageRoot: runtime.storageRoot,
    targetWorkspaceRoot: runtime.resolved?.rootPath ?? runtime.cwd,
    targetWorkspaceId: child.expectedWorkspaceId,
    agentDir: env.PI_CODING_AGENT_DIR,
  });
}

/** CC 工具入参中的路径字段（Read/Write/Edit/MultiEdit=file_path，
 *  NotebookEdit=notebook_path，Grep/Glob=path 可缺省）。 */
function ccPathOfInput(toolName: string, input: Record<string, unknown>): string | null {
  const field = toolName === "NotebookEdit" ? input.notebook_path : (input.file_path ?? input.path);
  return typeof field === "string" && field.length > 0 ? field : null;
}

/**
 * 本 handoff 实际授予的 CC 工具名集合（envelope.allowedTools 经 writeGrant
 * 结算后映射；恒含 workspace_memory MCP 工具）。envelope 读不到＝返回 null，
 * 调用方按"无法证明已授予"一律拒绝。
 *
 * 为什么必须在守卫侧再判一次：子进程的 `--allowedTools` 不是硬沙箱——CC
 * 会把它与用户 `~/.claude` 的 `permissions.allow` 取并集，用户全局放行的
 * WebFetch／WebSearch／Task／任意 mcp__* 因此会出现在子进程里；层 1 边界
 * 只有在守卫侧默认拒绝未授予工具时才真正闭合（AC-22）。
 */
export function ccGrantedToolNames(
  storageRoot: string,
  child: HandoffChildEnv,
  nowMs: number = Date.now(),
): ReadonlySet<string> | null {
  try {
    const envelope = new HandoffStore(storageRoot).tryRead(child.handoffId);
    if (envelope === null) return null;
    return new Set(toCcAllowedTools(effectiveAllowlist(envelope, nowMs)));
  } catch {
    return null;
  }
}

/**
 * CC 子进程工具调用边界判定。返回 null＝无边界语义（memory 面由 runtime
 * 治理），不表态；否则给出 allow／deny 决策。
 *
 * 判定顺序：先"是否被本 handoff 授予"（未授予／无法证明＝deny，覆盖
 * WebFetch／WebSearch／Task／未授予的写工具／任意第三方 mcp__* 工具），
 * 再按类别做路径／命令边界判定（写类缺路径参数＝deny，fail closed）。
 */
export function decideCcChildToolCall(
  boundary: HandoffBoundary,
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string,
  granted: ReadonlySet<string> | null,
): BoundaryDecision | null {
  if (granted === null) {
    return {
      allow: false,
      reason:
        `无法读取 handoff envelope 以确认工具授权，拒绝 ${toolName}（fail closed）`,
      attemptedPath: "",
    };
  }
  if (!granted.has(toolName)) {
    return {
      allow: false,
      reason:
        `本 handoff 未授予工具 ${toolName}（已授予：${[...granted].join("、") || "无"}）；` +
        "子进程只能使用任务包显式授权的工具，默认拒绝",
      attemptedPath: "",
    };
  }
  switch (ccToolCategory(toolName)) {
    case "read": {
      // Grep／Glob 缺省 path＝cwd（目标 workspace root 内，恒允许）。
      const target = ccPathOfInput(toolName, toolInput);
      return decideChildRead(boundary, target ?? cwd, cwd);
    }
    case "write": {
      const target = ccPathOfInput(toolName, toolInput);
      return target
        ? decideChildWrite(boundary, target, cwd)
        : {
            allow: false,
            reason: `${toolName} 缺少路径参数（file_path/notebook_path），fail closed 拒绝`,
            attemptedPath: "",
          };
    }
    case "bash": {
      const command = typeof toolInput.command === "string" ? toolInput.command : "";
      return decideChildBash(boundary, command);
    }
    case "memory":
    case "other":
      // memory 面由 runtime 治理（绑定校验＋读写治理）；其余工具无路径语义。
      return null;
  }
}

/** 被拒调用审计（AC-22：`handoff-path-denied`；审计失败不阻断拒绝）。 */
export function auditChildPathDenied(
  storageRoot: string,
  child: HandoffChildEnv,
  toolName: string,
  decision: Extract<BoundaryDecision, { allow: false }>,
): void {
  try {
    appendAuditLineSync(registryLayout(storageRoot).auditDir, {
      event: "handoff-path-denied",
      handoffId: child.handoffId,
      toolName,
      attemptedPath: decision.attemptedPath,
      reason: decision.reason,
      host: "claude-code",
    });
  } catch {
    // 审计失败仍必须拒绝（fail closed）。
  }
}
