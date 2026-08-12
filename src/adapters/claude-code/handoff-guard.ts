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
import { appendAuditLineSync } from "../../storage/registry/atomic-file.js";
import { registryLayout } from "../../storage/registry/registry-paths.js";
import type { WorkspaceMemoryRuntime } from "../shared/runtime.js";
import { ccToolCategory } from "./cc-tool-names.js";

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
 * CC 子进程工具调用边界判定。返回 null＝无边界语义（memory／other），
 * 不表态；否则给出 allow／deny 决策（写类缺路径参数＝deny，fail closed）。
 */
export function decideCcChildToolCall(
  boundary: HandoffBoundary,
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd: string,
): BoundaryDecision | null {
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
