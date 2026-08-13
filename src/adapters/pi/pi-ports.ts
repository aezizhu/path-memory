/**
 * Pi ExtensionContext → host-neutral ports 翻译层（02-架构方案 §6.1／ADR-10）。
 *
 * Pi 依赖只允许存在于 src/adapters/pi/（AC-19）；核心经这些 port 实现
 * 读取宿主事实。ExtensionContext 逐事件传入，因此以 holder 持有当前
 * ctx——session_shutdown 后 holder 置空，旧实例代码不得复用 session 对象
 * （§12 `/reload` 行）。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Pi 运行模式（ExtensionContext.mode 的字面量并集）。 */
export type PiExtensionMode = ExtensionContext["mode"];
import type {
  ConfirmationDecision,
  ConfirmationPort,
  ConfirmationRequest,
  HostContextPort,
  HostMode,
  StatusPort,
  StatusSnapshot,
} from "../../core/ports/index.js";
import { summarizeDiff } from "../../core/services/text-diff.js";

/** footer／通知使用的固定状态键。 */
export const STATUS_KEY = "workspace-memory";

/** Pi ExtensionMode → HostMode（handoff 子进程经 PI_WSM_HANDOFF_ID 识别）。 */
export function toHostMode(mode: PiExtensionMode, env: NodeJS.ProcessEnv = process.env): HostMode {
  if (env.PI_WSM_HANDOFF_ID) return "handoff-child";
  switch (mode) {
    case "tui":
      return "tui";
    case "rpc":
      return "rpc";
    case "json":
      return "json";
    case "print":
      return "print";
    default:
      // 未知模式按最保守的非交互处理（fail closed）。
      return "print";
  }
}

/**
 * 当前 ExtensionContext 持有器。session_start 时 bind、session_shutdown
 * 时 clear；ctx 缺失时各 port 按 fail closed 语义降级。
 */
export class PiContextHolder {
  private ctx: ExtensionContext | null = null;

  bind(ctx: ExtensionContext): void {
    this.ctx = ctx;
  }

  clear(): void {
    this.ctx = null;
  }

  get current(): ExtensionContext | null {
    return this.ctx;
  }
}

export class PiHostContext implements HostContextPort {
  constructor(
    private readonly holder: PiContextHolder,
    private readonly fallbackCwd: string,
  ) {}

  get cwd(): string {
    return this.holder.current?.cwd ?? this.fallbackCwd;
  }

  get hasUI(): boolean {
    return this.holder.current?.hasUI ?? false;
  }

  get mode(): HostMode {
    const ctx = this.holder.current;
    // ctx 缺失＝无法证明交互能力 → 按最保守模式处理（fail closed）。
    if (!ctx) return "print";
    return toHostMode(ctx.mode);
  }

  isProjectTrusted(): boolean {
    try {
      return this.holder.current?.isProjectTrusted() ?? false;
    } catch {
      return false;
    }
  }

  get sessionId(): string | null {
    // Pi 未在 ExtensionContext 暴露稳定 session id；以 null 表达（锁元数据
    // 用 PID + host 兜底，§9.1）。
    return null;
  }

  getEnv(name: string): string | undefined {
    return process.env[name];
  }
}

/**
 * ConfirmationPort（fail-closed 契约，Phase 5 矩阵在 Pi 原生路径复验）：
 * - 仅 tui／rpc（ctx.hasUI）可能 approved；
 * - print／json／handoff-child／ctx 缺失 → denied("non-interactive")；
 * - 对话异常／无应答 → denied（拒绝是安全默认值）。
 */
export class PiConfirmation implements ConfirmationPort {
  constructor(private readonly holder: PiContextHolder) {}

  async confirm(request: ConfirmationRequest): Promise<ConfirmationDecision> {
    const ctx = this.holder.current;
    if (!ctx || !ctx.hasUI || toHostMode(ctx.mode) === "handoff-child") {
      return { outcome: "denied", reason: "non-interactive" };
    }
    // 完整影响说明与 diff 先落进可滚动的对话流：ctx.ui.confirm 的确认控件
    // 本身不可滚动，长内容会被截在框里、用户只能盲选 yes/no。因此把完整内容
    // 经 notify 打进对话正文（§6.10：promote／forget 必须完整展示 diff），
    // 确认控件只保留一句简短提示。
    const full = [request.detail];
    if (request.diff !== null && request.diff.trim().length > 0) {
      const diff =
        request.diff.length > 8000 ? `${request.diff.slice(0, 8000)}\n…（diff 截断，共 ${request.diff.length} 字节）` : request.diff;
      full.push("", "── diff ──", diff);
    }
    try {
      ctx.ui.notify(`【待确认】${request.title}\n\n${full.join("\n")}`, "info");
    } catch {
      // notify 失败不阻断：确认控件仍会展示简短提示。
    }
    // 确认控件不可滚动且弹出时抢焦点——用户往往无法回滚查看对话里的完整
    // diff。因此控件内直接放一份严格有界的紧凑摘要（净增删行数＋前若干条
    // 变更行，见 summarizeDiff），确保不用滚动即可决策；完整 diff 仍在上方
    // 对话流留档。
    const hasDiff = request.diff !== null && request.diff.trim().length > 0;
    const firstLine = request.detail.split("\n", 1)[0] ?? request.detail;
    const shortDetail = firstLine.length > 400 ? `${firstLine.slice(0, 400)}…` : firstLine;
    const message = hasDiff
      ? `${shortDetail}\n\n${summarizeDiff(request.diff!)}\n\n（完整 diff 见上方对话）`
      : shortDetail;
    try {
      const approved = await ctx.ui.confirm(request.title, message);
      return approved === true
        ? { outcome: "approved" }
        : { outcome: "denied", reason: "user-denied" };
    } catch (error) {
      return { outcome: "denied", reason: `confirmation-error: ${String(error)}` };
    }
  }
}

/** StatusPort：footer 常驻状态＋notify 主动通知（degraded 必达用户）。 */
export class PiStatus implements StatusPort {
  constructor(private readonly holder: PiContextHolder) {}

  updateStatus(snapshot: StatusSnapshot): void {
    const ctx = this.holder.current;
    if (!ctx) return;
    try {
      ctx.ui.setStatus(
        STATUS_KEY,
        `Agent: ${snapshot.agentName} · memory ${snapshot.layers} · rev ${snapshot.revision} · ${snapshot.health}`,
      );
    } catch {
      // footer 失败不致命（print 模式 setStatus 为 no-op）。
    }
  }

  notify(level: "info" | "warning" | "error", message: string): void {
    const ctx = this.holder.current;
    if (!ctx) return;
    try {
      ctx.ui.notify(message, level === "info" ? "info" : level);
    } catch {
      // 同上：无 UI 宿主的 notify 允许为 no-op。
    }
  }

  clear(): void {
    const ctx = this.holder.current;
    if (!ctx) return;
    try {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    } catch {
      // 清理失败不阻塞 shutdown。
    }
  }
}
