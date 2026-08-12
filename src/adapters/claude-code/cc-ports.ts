/**
 * Claude Code → host-neutral ports 翻译层（CC adapter 计划 §port 要点）。
 *
 * 与 pi-ports 对位：CC hooks 是无状态进程外调用，没有常驻
 * ExtensionContext——宿主事实在进程入口一次性采集（hook stdin＋env），
 * 以不可变 facts 构造各 port。
 *
 * 模式判定（fail closed，同 Pi toHostMode）：
 * - `PI_WSM_HANDOFF_ID` 优先 → handoff-child（跨宿主线协议共享）；
 * - CLAUDE_CODE_ENTRYPOINT 证明交互 → tui；
 * - headless（`claude -p` 会把 entrypoint 覆写为 sdk-cli；sdk-ts／sdk-py
 *   为 SDK 驱动）与一切未知值 → print（最保守非交互）。
 *   实测基线：CC 2.1.227／2.1.228 二进制静态提取（交互 TUI＝"cli"，
 *   桌面宿主＝"claude-desktop"；`-p` 时 "cli"→"sdk-cli" 覆写）。
 */
import type {
  ConfirmationDecision,
  ConfirmationPort,
  ConfirmationRequest,
  HostContextPort,
  HostMode,
  StatusPort,
  StatusSnapshot,
} from "../../core/ports/index.js";
import { detectHandoffChild } from "../../collaboration/handoff-child-env.js";

/** 已证明存在交互 UI 的 CLAUDE_CODE_ENTRYPOINT 值（实测枚举，白名单）。 */
const INTERACTIVE_ENTRYPOINTS: ReadonlySet<string> = new Set(["cli", "claude-desktop"]);

/** CC 环境 → HostMode（白名单外一律 print：未知即非交互，fail closed）。 */
export function toCcHostMode(env: NodeJS.ProcessEnv = process.env): HostMode {
  if (detectHandoffChild(env)) return "handoff-child";
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT;
  if (entrypoint !== undefined && INTERACTIVE_ENTRYPOINTS.has(entrypoint)) return "tui";
  return "print";
}

/** footer 模板——与 pi-ports.PiStatus.updateStatus 的字符串逐字同格式。 */
export function renderFooterLine(snapshot: StatusSnapshot): string {
  return `Agent: ${snapshot.agentName} · memory ${snapshot.layers} · rev ${snapshot.revision} · ${snapshot.health}`;
}

/** 进程入口一次性采集的宿主事实（hook stdin＋env）。 */
export interface CcHostFacts {
  readonly cwd: string;
  /** hook stdin 的 session_id；MCP server 内为 null（锁元数据 PID 兜底）。 */
  readonly sessionId: string | null;
  /** hook stdin 的 permission_mode（CC-3 门控参考；statusline 无此字段）。 */
  readonly permissionMode?: string | null;
  /** 测试注入的环境视图；缺省 process.env。 */
  readonly env?: NodeJS.ProcessEnv;
}

export class CcHostContext implements HostContextPort {
  readonly cwd: string;
  readonly sessionId: string | null;
  /** CC 权限模式原文（HostContextPort 无此概念，CC 门控层单独消费）。 */
  readonly permissionMode: string | null;
  private readonly envView: NodeJS.ProcessEnv;

  constructor(facts: CcHostFacts) {
    this.cwd = facts.cwd;
    this.sessionId = facts.sessionId;
    this.permissionMode = facts.permissionMode ?? null;
    this.envView = facts.env ?? process.env;
  }

  get mode(): HostMode {
    return toCcHostMode(this.envView);
  }

  get hasUI(): boolean {
    // 唯一可证明的交互面是 TUI（权限弹窗）；print／handoff-child 无 UI。
    return this.mode === "tui";
  }

  isProjectTrusted(): boolean {
    // 替代实现（计划 §port 要点已标注）：CC 未暴露信任查询 API；
    // hook／MCP 进程只会由 CC 在已通过其自身项目信任门的会话内调起，
    // 因此进程存在本身即视为已信任。
    return true;
  }

  getEnv(name: string): string | undefined {
    return this.envView[name];
  }
}

/**
 * ConfirmationPort——CC-3 桩。真实实现是 gate-token 握手（PreToolUse
 * 预确认签发单次 token，MCP 内重算输入 hash 原子消费）；落地前一切
 * 确认请求 fail closed，绝不放行高危写。
 */
export class CcConfirmation implements ConfirmationPort {
  async confirm(_request: ConfirmationRequest): Promise<ConfirmationDecision> {
    return {
      outcome: "denied",
      reason: "cc-confirmation-pending：gate-token 握手（CC-3）尚未接线，确认类操作 fail closed",
    };
  }
}

export interface CcNotice {
  readonly level: "info" | "warning" | "error";
  readonly message: string;
}

/**
 * StatusPort：updateStatus＝no-op（CC statusline 是拉模型，进程内推送
 * 无处可去）；notify 缓冲，由进程出口统一送达用户（hook 的
 * systemMessage／MCP envelope 的 notices 块）——degraded 必达。
 */
export class CcStatus implements StatusPort {
  private buffered: CcNotice[] = [];

  updateStatus(_snapshot: StatusSnapshot): void {
    // statusline 拉模型：常驻状态由 statusline 进程按需重算。
  }

  notify(level: "info" | "warning" | "error", message: string): void {
    this.buffered.push({ level, message });
  }

  /** 取走全部缓冲通知（进程出口调用一次）。 */
  drainNotices(): readonly CcNotice[] {
    const drained = this.buffered;
    this.buffered = [];
    return drained;
  }
}
