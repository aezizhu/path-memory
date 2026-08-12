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
import { consumeGateToken } from "./gate-token.js";
import type { CcGateToken } from "./gate-token.js";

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

/** 中途嵌套确认：CC 工具面无法在执行中弹出第二次权限询问（标注限制）。 */
const MID_FLIGHT_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "scanner-override",
  "approve-reference-escape",
]);

/** CcConfirmation 的 gate 事实（MCP server 每 tools/call 注入）。 */
export interface CcConfirmationFacts {
  readonly storageRoot: string;
  /**
   * 本次工具调用的原始入参（token 消费的 hash 重算依据）。
   * hook／statusline 进程没有 gate 面 → null，一切确认 fail closed。
   */
  readonly toolInput: Record<string, unknown> | null;
  /** 测试注入时钟；缺省 Date.now。 */
  readonly now?: () => number;
  /**
   * 执行时刻的层 revision 读取器（runtime.currentRevisions）。token 携带的
   * pin 与之比对：不一致＝用户批准后该层被并发写入，已批准的 diff 失效 →
   * 拒绝（TOCTOU 闭合）。缺省＝无法核对漂移，带 pin 的 token 一律拒绝。
   */
  readonly currentRevisions?: () => {
    readonly master: number | null;
    readonly workspace: number | null;
  };
}

/**
 * ConfirmationPort——gate-token 握手（CC adapter 计划 §Confirmation）：
 * 用户批准发生在 PreToolUse ask（执行前），governance 在执行中调 confirm；
 * 本实现重算入参 hash 并原子消费 PreToolUse 签发的单次 token 作为批准
 * 凭据（rename-then-read，gate-token.ts）。
 *
 * fail-closed 契约：
 * - 无 gate 事实（hook／statusline 进程）／无 token／token 过期 →
 *   denied("non-interactive")——用户删掉 PreToolUse hook 也 fail closed
 *   （零信任 hook 存在性）；
 * - scanner-override／approve-reference-escape 恒 denied：CC 工具面做不到
 *   执行中的嵌套确认（与 Pi 工具面一致，仅 Pi 命令面提供；标注限制）；
 * - 一次工具调用内的多段确认（accept 的 grant-handoff-write＋accept-handoff）
 *   共享同一次用户批准：PreToolUse ask 的确认体已呈现全部影响，token
 *   在本进程内消费一次后对本次调用余下的确认段保持 approved（跨进程
 *   仍是单次使用——文件已被原子认领删除）。
 */
export class CcConfirmation implements ConfirmationPort {
  /** 本进程内已消费的 token（单次工具调用的多段确认共享一次批准）。 */
  private armedToken: CcGateToken | null = null;

  constructor(private readonly facts: CcConfirmationFacts | null = null) {}

  async confirm(request: ConfirmationRequest): Promise<ConfirmationDecision> {
    if (MID_FLIGHT_ONLY_ACTIONS.has(request.action)) {
      return {
        outcome: "denied",
        reason:
          `cc-mid-flight-confirmation-unsupported：CC 工具面无法在执行中就 ${request.action} ` +
          "发起嵌套确认（仅 Pi 命令面提供此路径），fail closed",
      };
    }
    if (this.facts === null || this.facts.toolInput === null) {
      return { outcome: "denied", reason: "non-interactive" };
    }
    if (this.armedToken !== null) {
      return { outcome: "approved" };
    }
    try {
      const result = consumeGateToken(
        this.facts.storageRoot,
        this.facts.toolInput,
        (this.facts.now ?? Date.now)(),
      );
      if (result.consumed) {
        const stale = this.pinDrift(result.token);
        if (stale !== null) return { outcome: "denied", reason: stale };
        this.armedToken = result.token;
        return { outcome: "approved" };
      }
    } catch {
      // 消费异常按无 token 处理（拒绝是安全默认值）。
    }
    return { outcome: "denied", reason: "non-interactive" };
  }

  /**
   * pin 漂移核对：返回拒绝原因，null＝无漂移可放行。token 已被原子消费，
   * 漂移时不回退——强制重新走一次 ask，让用户看到含并发写入的新 diff。
   */
  private pinDrift(token: CcGateToken): string | null {
    const pin = token.pin;
    if (pin === null) return null; // 不改记忆层内容的动作，无漂移语义。
    const read = this.facts?.currentRevisions;
    if (!read) {
      return (
        "gate-stale-unverifiable：本进程无法读取当前 revision 以核对批准时的" +
        "基线（fail closed），请在交互会话中重新执行该动作"
      );
    }
    let now: { master: number | null; workspace: number | null };
    try {
      now = read();
    } catch (error) {
      return `gate-stale-unverifiable：读取当前 revision 失败（fail closed）：${String(error)}`;
    }
    const actual = (pin.layer === "master" ? now.master : now.workspace) ?? 0;
    if (actual === pin.revision) return null;
    return (
      `gate-stale-revision：${pin.layer} 层在你批准之后被并发写入` +
      `（批准时 revision ${pin.revision}，现在 ${actual}）——你看到的 diff 已不描述` +
      "将要发生的变更，本次执行已拒绝。请重新发起该动作以查看最新 diff 后再确认。"
    );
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
