/**
 * Handoff 父子进程协议常量（02-架构方案 §10.3／ADR-06）。
 *
 * broker（collaboration/broker.ts）与目标侧子进程适配层
 * （adapters/pi/handoff-child.ts）共用：环境变量名、固定 argv 提示语、
 * workspace 失配退出码与 stderr 标记、任务包渲染。
 */
import type { HandoffEnvelope } from "../core/domain/handoff.js";

/** §10.3 环境变量（argv 不携带任务正文；正文经 0600 任务文件传递）。 */
export const ENV_HANDOFF_ID = "PI_WSM_HANDOFF_ID";
export const ENV_HANDOFF_FILE = "PI_WSM_HANDOFF_FILE";
export const ENV_HANDOFF_DEPTH = "PI_WSM_HANDOFF_DEPTH";
export const ENV_EXPECTED_WORKSPACE = "PI_WSM_EXPECTED_WORKSPACE";

/** argv 固定提示语（任务正文由目标侧记忆扩展注入本会话上下文）。 */
export const HANDOFF_CHILD_INSTRUCTION =
  "执行 handoff 任务，任务正文已由记忆扩展注入本会话上下文";

/**
 * 子进程 session_start 校验 PI_WSM_EXPECTED_WORKSPACE 失配时的退出码与
 * stderr 标记（§10.3：不一致立即退出，broker 回报 failed(workspace-mismatch)）。
 */
export const WORKSPACE_MISMATCH_EXIT_CODE = 86;
export const WORKSPACE_MISMATCH_MARKER = "PI_WSM_WORKSPACE_MISMATCH";

/** 写工具集合（默认剥离；仅 writeGrant 有效时按凭据解锁，§10.3）。 */
export const WRITE_TOOL_NAMES: readonly string[] = ["write", "edit"];

/**
 * 有效工具 allowlist（§10.3：写工具仅 writeGrant 有效期内按凭据解锁）。
 *
 * 单一真源：broker 用它构造子进程 `--tools`／`--allowedTools`，目标侧守卫
 * 用同一函数判定"该工具是否真被本 handoff 授予"——两端必须同判，否则
 * 宿主自身的全局 allow 规则会把未授予的工具放进子进程（CC 的 allowedTools
 * 与用户 permissions.allow 取并集）。
 */
export function effectiveAllowlist(envelope: HandoffEnvelope, nowMs: number): string[] {
  const grant = envelope.writeGrant;
  const grantValid =
    grant !== null && grant.handoffId === envelope.handoffId && Date.parse(grant.expiresAt) > nowMs;
  const tools = envelope.allowedTools.filter((t) => grantValid || !WRITE_TOOL_NAMES.includes(t));
  if (grantValid) {
    for (const t of [...grant.tools, "workspace_memory"]) {
      if (!tools.includes(t)) tools.push(t);
    }
  }
  return tools;
}

/** 任务包渲染（写入 task.prompt；子进程侧注入本会话上下文）。 */
export function renderTaskPacket(envelope: HandoffEnvelope): string {
  const lines = [
    "# Handoff 任务包",
    "",
    `- handoffId: ${envelope.handoffId}`,
    `- fromWorkspaceId: ${envelope.fromWorkspaceId}`,
    `- toWorkspaceId: ${envelope.toWorkspaceId}`,
    `- depth: ${envelope.depth}`,
    "",
    "## 任务",
    "",
    envelope.task,
    "",
    "## 上下文（最小必要摘要）",
    "",
    envelope.context.length > 0 ? envelope.context : "（无）",
    "",
    "## 参考文件（已经 broker realpath 校验）",
    "",
    ...(envelope.references.length > 0
      ? envelope.references.map((r) => `- ${r}`)
      : ["（无）"]),
    "",
    "## Success Criteria",
    "",
    ...envelope.successCriteria.map((c, i) => `${i + 1}. ${c}`),
    "",
    "## 回传要求（reportBack）",
    "",
    "任务结束时，最终回复必须包含一个 ```json fenced block，形如：",
    "",
    "```json",
    JSON.stringify(
      {
        summary: "结论摘要",
        verdicts: envelope.successCriteria.map((c) => ({
          criterion: c,
          met: false,
          evidence: "文件路径:行号 或 artifact 路径",
        })),
      },
      null,
      2,
    ),
    "```",
    "",
    "verdicts 必须覆盖每一条 success criteria，evidence 必须给出可核查的证据引用。",
    "",
  ];
  return lines.join("\n");
}
