/**
 * S4 共享类型：合并优先级、上下文预算与检索条目
 * （02-架构方案 §6.6／§6.7／§8.1／§13，01-需求文档 FR-10／FR-11）。
 *
 * 独立新文件（不并入既有 domain 文件）：S4 所有权约定——需要新增共享
 * 类型时放本文件，不改动 S2／S3 所有权文件。
 */
import type { Revision, WorkspaceId } from "./ids.js";
import type { MemoryLayer } from "./memory-proposal.js";
import type { OverlaySegment } from "../ports/context-injector-port.js";

/**
 * §8.1 七级优先级（deterministic merge／precedence 的唯一权威顺序）。
 * 数字越小优先级越高；composer 按此为每段标注 precedence，
 * 冲突不静默解决——Master 与 workspace 语义冲突时标出两者来源由用户决策（§8.2）。
 */
export const PRECEDENCE_LEVELS = [
  "pi-platform-rules", // 1. Pi 平台及系统／开发者规则（不由本系统注入）
  "explicit-user-instruction", // 2. 当前用户明确指令（不由本系统注入）
  "native-project-context", // 3. Pi 原生项目上下文 AGENTS.md／CLAUDE.md（不由本系统注入）
  "master-protected-principles", // 4. Master protected principles
  "workspace-overlay", // 5. Workspace identity 与 project-specific memory
  "master-defaults", // 6. Master 普通默认值（可被更具体的 workspace 事实细化）
  "retrieved-history", // 7. 检索出的历史记录和 daily
] as const;

export type PrecedenceLevel = (typeof PRECEDENCE_LEVELS)[number];

/** precedence 名称 → 1-based 等级号。 */
export function precedenceRank(level: PrecedenceLevel): number {
  return PRECEDENCE_LEVELS.indexOf(level) + 1;
}

/** §13 `contextBudgetBytes` 三段字节预算。 */
export interface ContextBudgetBytes {
  readonly masterCore: number;
  readonly workspaceCore: number;
  readonly retrieved: number;
}

/** §13 默认值。 */
export const DEFAULT_CONTEXT_BUDGET: ContextBudgetBytes = {
  masterCore: 16_384,
  workspaceCore: 24_576,
  retrieved: 16_384,
};

/** 检索结果条目（§6.7 第 4 步：带文件、行号、时间和层级）。 */
export interface RetrievedMemoryItem {
  readonly layer: MemoryLayer;
  /** 相对存储根的可读路径（如 `workspaces/<uuid>/MEMORY.md`）。 */
  readonly file: string;
  /** 1-based 命中行号。 */
  readonly line: number;
  /** daily 条目的 `YYYY-MM-DD`；非 daily 为 null。 */
  readonly date: string | null;
  /** 命中行附近的摘录（受字节上限约束）。 */
  readonly excerpt: string;
  /** 排序分（确定性：同分按 file+line 字典序）。 */
  readonly score: number;
  /**
   * true＝内容来自 daily／proposal 等模型生成未确认层，注入时必须
   * 包裹 untrusted-content fence（§6.6）。
   */
  readonly untrusted: boolean;
}

/** 检索输入文档（检索服务保持纯函数，文件加载由 store 层完成）。 */
export interface SearchableDocument {
  readonly layer: MemoryLayer;
  readonly file: string;
  readonly date: string | null;
  readonly untrusted: boolean;
  readonly content: string;
}

/** composer 段（OverlaySegment 加 §8.1 precedence 与字节计量）。 */
export interface ComposedSegment extends OverlaySegment {
  readonly precedence: PrecedenceLevel;
  /** 渲染后本段字节数（预算报告用）。 */
  readonly bytes: number;
  /** 超预算截断掉的字节数（0＝未截断；protected principles 恒 0）。 */
  readonly truncatedBytes: number;
}

/** 单段预算占用。 */
export interface BudgetSectionReport {
  readonly title: string;
  readonly bytes: number;
  readonly truncatedBytes: number;
}

/** 三段预算报告（/memory-preview-context 的预算占用视图）。 */
export interface BudgetReport {
  readonly limits: ContextBudgetBytes;
  readonly masterCoreBytes: number;
  readonly workspaceCoreBytes: number;
  readonly retrievedBytes: number;
  /** protected principles 单独超出 masterCore 预算的字节数（>0 时提示整理，FR-11）。 */
  readonly protectedOverrunBytes: number;
  /** 检索段因预算被丢弃的条目数。 */
  readonly droppedRetrievedCount: number;
  readonly sections: readonly BudgetSectionReport[];
}

/** 层读取失败的显式降级信息（绝不折叠成空记忆，§6.6）。 */
export interface DegradedLayerInfo {
  readonly layer: MemoryLayer;
  readonly error: string;
}

/** ADR-11 安全 checkpoint 快照：核心前缀在两个 checkpoint 之间字节稳定。 */
export interface CoreContextSnapshot {
  readonly workspaceId: WorkspaceId;
  /** 快照时的核心前缀（core＋degraded＋boundaries 段渲染字节，含结尾分隔）。 */
  readonly corePrefixText: string;
  readonly masterRevision: Revision;
  readonly workspaceRevision: Revision;
  /** 快照产生原因（session-start 或受控刷新）。 */
  readonly takenAt: "session-start" | "controlled-refresh";
}
