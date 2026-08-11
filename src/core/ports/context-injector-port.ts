/**
 * ContextInjectorPort（02-架构方案 §6.6／ADR-11）。
 *
 * 核心把组装完成的上下文 overlay 交给宿主注入系统提示。
 * 契约（由 adapter 执法、contract test 判定）：
 * - 追加（systemPrompt + overlay），绝不替换宿主系统提示；
 * - 核心前缀段在安全 checkpoint 之间字节稳定（保护 prompt cache）；
 * - 读取失败不得注入空记忆，必须注入 degraded 状态；
 * - 检索出的 daily／proposal 内容包裹 untrusted-content fence。
 */
import type { Revision } from "../domain/ids.js";
import type { MemoryLayer } from "../domain/memory-proposal.js";

/** overlay 中单段的来源标注（§6.6：每一段附来源层和 revision）。 */
export interface OverlaySegment {
  /** 段标题（如 "Master: Protected Principles"）。 */
  readonly title: string;
  readonly layer: MemoryLayer;
  readonly revision: Revision;
  readonly content: string;
  /**
   * 稳定段（核心前缀）在安全 checkpoint 之间不得变化；
   * 检索段（retrieved）可每 turn 变化。
   */
  readonly kind: "core" | "retrieved" | "boundaries" | "degraded";
  /** true 时 adapter 必须包裹 untrusted-content fence。 */
  readonly untrusted: boolean;
}

export interface ContextOverlay {
  readonly segments: readonly OverlaySegment[];
  /** 组装时使用的 Master revision（受控刷新判定基准，ADR-11）。 */
  readonly masterRevision: Revision;
  /** 组装时使用的 workspace revision。 */
  readonly workspaceRevision: Revision;
}

export interface ContextInjectorPort {
  /** 在宿主的 before_agent_start（或等价扩展点）追加 overlay。 */
  injectOverlay(overlay: ContextOverlay): void;
}
