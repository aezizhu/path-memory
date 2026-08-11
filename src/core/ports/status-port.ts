/**
 * StatusPort（02-架构方案 §6.10 TUI footer／§6.6 degraded 通知）。
 *
 * 核心向宿主上报可见状态；无 UI 宿主可将 footer 落为 no-op，
 * 但 degraded／error 通知必须以宿主可用的方式送达用户。
 */
import type { Revision } from "../domain/ids.js";

export type MemoryHealth = "healthy" | "degraded" | "error";

/** footer 内容（`Agent: project-api · memory master+workspace · rev 12 · healthy`）。 */
export interface StatusSnapshot {
  readonly agentName: string;
  /** 已加载层（如 "master+workspace"）。 */
  readonly layers: string;
  readonly revision: Revision;
  readonly health: MemoryHealth;
}

export interface StatusPort {
  /** 更新常驻状态展示（TUI footer）。 */
  updateStatus(snapshot: StatusSnapshot): void;
  /**
   * 主动通知（degraded 读取、external-edit 检测、durability: reduced 等）。
   * 操作者可见时间一律 Asia/Singapore（Phase 5 工作项 7）。
   */
  notify(level: "info" | "warning" | "error", message: string): void;
}
