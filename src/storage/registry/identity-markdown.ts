/**
 * IDENTITY.md 公开投影字段解析（02-架构方案 §9.4 第 2 条，FR-31）。
 *
 * workspace 层是公开身份的权威来源；手工编辑 IDENTITY.md 改动 Agent
 * 名称等公开字段后，外部编辑检测须从正文重算字段并同步 workspace.json
 * 与 Registry 投影。字段以键值行声明（迁移器与 /memory-init 同款约定）：
 *
 * ```markdown
 * # 工作区身份
 * - agentName: project-api
 * - displayName: Project API 助手
 * - publicRole: 后端记忆管理
 * ```
 *
 * 未声明的字段返回 null（保持 workspace.json 现值，不视为清空）。
 */

export interface ParsedIdentityFields {
  readonly agentName: string | null;
  readonly displayName: string | null;
  readonly publicRole: string | null;
}

const FIELD_PATTERN = /^[\s>*-]*(agentName|displayName|publicRole)\s*[:：]\s*(.+?)\s*$/;

export function parseIdentityMarkdownFields(content: string): ParsedIdentityFields {
  let agentName: string | null = null;
  let displayName: string | null = null;
  let publicRole: string | null = null;
  for (const line of content.split("\n")) {
    const match = FIELD_PATTERN.exec(line);
    if (!match) continue;
    const value = match[2]!;
    if (match[1] === "agentName" && agentName === null) agentName = value;
    else if (match[1] === "displayName" && displayName === null) displayName = value;
    else if (match[1] === "publicRole" && publicRole === null) publicRole = value;
  }
  return { agentName, displayName, publicRole };
}
