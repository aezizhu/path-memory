/**
 * HostContextPort（02-架构方案 ADR-10／03-完整开发计划 Phase 2）。
 *
 * 核心从宿主读取环境事实的唯一通道；核心代码不得直接 import
 * `@earendil-works/*`（AC-19），Pi 的 `ExtensionContext` 只在
 * adapters/pi/ 内被翻译成本接口。
 */

/**
 * 宿主运行模式（AC-18 模式矩阵 ＋ handoff 子进程）：
 * - `tui`：交互式，允许执行确认类写入；
 * - `rpc`：可通过协议交互（§12），确认仍须明确语义——宿主必须真正取得
 *   用户应答后才算 approved，无应答按 denied 处理；
 * - `print`／`json`：无交互 UI，确认类操作 fail closed 或仅落 proposal；
 * - `handoff-child`：handoff broker 启动的目标子进程（§10.3），恒 fail closed。
 */
export type HostMode = "tui" | "rpc" | "print" | "json" | "handoff-child";

/** 确认类操作是否可能被批准（Phase 5 四模式契约矩阵的模式侧判定）。 */
export function modeSupportsConfirmation(mode: HostMode): boolean {
  return mode === "tui" || mode === "rpc";
}

export interface HostContextPort {
  /** 当前工作目录（resolver 的输入，§6.2）。 */
  readonly cwd: string;
  /** 是否存在交互 UI（Pi ctx.hasUI）。 */
  readonly hasUI: boolean;
  readonly mode: HostMode;
  /** 宿主项目信任判定（Pi isProjectTrusted() 为同步返回）。 */
  isProjectTrusted(): boolean;
  /** 宿主会话标识（审计与锁元数据用；无会话概念的宿主返回 null）。 */
  readonly sessionId: string | null;
  /** 读取环境变量（handoff 子进程经 PI_WSM_* 变量接收元数据，§10.3）。 */
  getEnv(name: string): string | undefined;
}
