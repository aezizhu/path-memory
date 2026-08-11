/**
 * Handoff Broker（02-架构方案 §10.3／§10.5／§10.6，03-完整开发计划
 * Phase 7 工作项 4／5／7／11／12／13）。
 *
 * 职责：目标预检 → 任务文件（0600）→ 子进程 spawn（目标 cwd、环境变量
 * 元数据、argv 固定提示语）→ NDJSON 事件消费 → 终态判定与证据落盘。
 *
 * 状态触发（§10.6 权威表）：
 * - accepted→failed(target-unavailable)：预检失败，不启动子进程；
 * - accepted→failed(spawn-error)：预检通过但 spawn 失败；
 * - accepted→running：spawn 成功（executor＝PID／host／lease）；
 * - running→completed：退出码 0 且 result 通过 reportBack 校验；
 * - running→failed(report-invalid)：退出码 0 但 result 缺失／未过校验；
 * - running→failed(timeout|workspace-mismatch|error)：对应诊断；
 * - running→cancelled(user-abort)：用户取消（AbortSignal→SIGTERM→SIGKILL）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorkspaceMatch } from "../core/services/resolver.js";
import type { RegistryDocument, ResolverEnv } from "../core/domain/registry-types.js";
import type { HandoffEnvelope, HandoffUsage } from "../core/domain/handoff.js";
import type {
  AgentExecutionHandle,
  AgentExecutorPort,
} from "../core/ports/agent-executor-port.js";
import type { ConfirmationPort } from "../core/ports/confirmation-port.js";
import { appendAuditLineSync, nowSingaporeIso } from "../storage/registry/atomic-file.js";
import { registryLayout } from "../storage/registry/registry-paths.js";
import type { CollaborationConfig } from "./collab-config.js";
import type { HandoffStore } from "./handoff-store.js";
import { extractReportCandidate, validateReportBack } from "./report-back.js";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
  HANDOFF_CHILD_INSTRUCTION,
  renderTaskPacket,
  WORKSPACE_MISMATCH_EXIT_CODE,
  WORKSPACE_MISMATCH_MARKER,
  WRITE_TOOL_NAMES,
} from "./handoff-protocol.js";

/** maxParallel 触顶：不做状态转换，调用方可稍后重试（envelope 留 accepted）。 */
export class HandoffBusyError extends Error {
  constructor(readonly running: number, readonly maxParallel: number) {
    super(`handoff 并发已达上限：running ${running} ≥ maxParallel ${maxParallel}（§10.5）`);
    this.name = "HandoffBusyError";
  }
}

export interface HandoffBrokerDeps {
  readonly storageRoot: string;
  readonly store: HandoffStore;
  readonly config: CollaborationConfig;
  readonly executor: AgentExecutorPort;
  readonly loadRegistry: () => RegistryDocument;
  readonly resolverEnv: ResolverEnv;
  readonly clock?: () => number;
  readonly hostname?: string;
}

export interface ExecuteOptions {
  readonly abortSignal?: AbortSignal;
}

export class HandoffBroker {
  private readonly deps: HandoffBrokerDeps;
  private readonly clock: () => number;
  private readonly hostname: string;
  private readonly auditDir: string;

  constructor(deps: HandoffBrokerDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
    this.hostname = deps.hostname ?? os.hostname();
    this.auditDir = registryLayout(deps.storageRoot).auditDir;
  }

  private audit(event: string, fields: Record<string, unknown>): void {
    appendAuditLineSync(this.auditDir, { event, ...fields }, this.clock());
  }

  /**
   * pending→accepted：仅用户确认可触发（§10.6）。非交互模式经
   * ConfirmationPort 恒 denied——envelope 留 pending，fail closed。
   */
  async accept(
    handoffId: string,
    confirmation: ConfirmationPort,
  ): Promise<{ accepted: boolean; envelope: HandoffEnvelope; reason: string | null }> {
    const envelope = this.deps.store.read(handoffId);
    if (envelope.status !== "pending") {
      return { accepted: false, envelope, reason: `status 不是 pending（当前 ${envelope.status}）` };
    }
    const decision = await confirmation.confirm({
      action: "accept-handoff",
      title: `执行 handoff：${envelope.handoffId.slice(0, 8)} → ${envelope.toWorkspaceId.slice(0, 8)}`,
      detail: [
        `from: ${envelope.fromWorkspaceId}`,
        `to: ${envelope.toWorkspaceId}`,
        `task: ${envelope.task.slice(0, 400)}`,
        `allowedTools: ${envelope.allowedTools.join(", ")}`,
        `successCriteria: ${envelope.successCriteria.length} 条`,
      ].join("\n"),
      diff: null,
    });
    if (decision.outcome !== "approved") {
      const reason = decision.outcome === "denied" ? decision.reason : "proposal-created";
      return { accepted: false, envelope, reason };
    }
    const accepted = this.deps.store.transition(handoffId, "accepted", { statusReason: null });
    this.audit("handoff-accept", { handoffId, confirmedAt: nowSingaporeIso(this.clock()) });
    return { accepted: true, envelope: accepted, reason: null };
  }

  /** 目标绑定预检（§10.3）：canonicalPath 存在、state active、resolver 命中 to。 */
  private preflight(envelope: HandoffEnvelope, doc: RegistryDocument): { ok: boolean; detail: string } {
    const entry = doc.workspaces[envelope.toWorkspaceId];
    if (!entry) return { ok: false, detail: `目标 workspace 未注册：${envelope.toWorkspaceId}` };
    if (entry.state !== "active") {
      return { ok: false, detail: `目标 workspace state=${entry.state}（非 active）` };
    }
    let isDir = false;
    try {
      isDir = fs.statSync(entry.canonicalPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) return { ok: false, detail: `目标 canonicalPath 不存在：${entry.canonicalPath}` };
    const match = resolveWorkspaceMatch(entry.canonicalPath, doc, this.deps.resolverEnv);
    if (match.kind === "new" || match.kind === "fs-identity") {
      return { ok: false, detail: `resolver 未命中目标 workspace（kind=${match.kind}）` };
    }
    if (match.workspaceId !== envelope.toWorkspaceId) {
      return {
        ok: false,
        detail: `resolver 命中 ${match.workspaceId} ≠ toWorkspaceId ${envelope.toWorkspaceId}`,
      };
    }
    return { ok: true, detail: "preflight ok" };
  }

  /** 有效工具 allowlist（§10.3：写工具仅 writeGrant 有效期内按凭据解锁）。 */
  effectiveAllowlist(envelope: HandoffEnvelope): string[] {
    const grant = envelope.writeGrant;
    const grantValid =
      grant !== null &&
      grant.handoffId === envelope.handoffId &&
      Date.parse(grant.expiresAt) > this.clock();
    const tools = envelope.allowedTools.filter(
      (t) => grantValid || !WRITE_TOOL_NAMES.includes(t),
    );
    if (grantValid) {
      for (const t of [...grant.tools, "workspace_memory"]) {
        if (!tools.includes(t)) tools.push(t);
      }
    }
    return tools;
  }

  /**
   * accepted → 终态全流程。返回终态 envelope（绝不把失败折叠为 completed）。
   */
  async execute(handoffId: string, options: ExecuteOptions = {}): Promise<HandoffEnvelope> {
    const store = this.deps.store;
    const envelope = store.read(handoffId);
    if (envelope.status !== "accepted") {
      throw new Error(`execute 需要 accepted 状态（当前 ${envelope.status}）`);
    }

    // ── 预检（失败即 failed(target-unavailable)，不启动子进程） ─────────
    const doc = this.deps.loadRegistry();
    const preflight = this.preflight(envelope, doc);
    if (!preflight.ok) {
      this.audit("handoff-preflight-failed", { handoffId, detail: preflight.detail });
      return store.transition(handoffId, "failed", { statusReason: "target-unavailable" });
    }
    const targetRoot = doc.workspaces[envelope.toWorkspaceId]!.canonicalPath;

    // ── maxParallel（中央并发计数；触顶不转换状态） ─────────────────────
    const running = store.countRunning();
    if (running >= this.deps.config.maxParallel) {
      throw new HandoffBusyError(running, this.deps.config.maxParallel);
    }

    // ── 任务文件（0600）＋子进程启动（§10.3 调用形态） ──────────────────
    const taskFile = store.writeTaskPrompt(handoffId, renderTaskPacket(envelope));
    const allowedTools = this.effectiveAllowlist(envelope);
    let handle: AgentExecutionHandle;
    try {
      handle = await this.deps.executor.spawn({
        cwd: targetRoot,
        env: {
          [ENV_HANDOFF_ID]: envelope.handoffId,
          [ENV_HANDOFF_FILE]: taskFile,
          [ENV_HANDOFF_DEPTH]: String(envelope.depth),
          [ENV_EXPECTED_WORKSPACE]: envelope.toWorkspaceId,
        },
        allowedTools,
        instruction: HANDOFF_CHILD_INSTRUCTION,
        timeoutMs: envelope.timeoutMs,
        ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      });
    } catch (error) {
      // 预检通过但 spawn 失败：failed(spawn-error)，不滞留 accepted（§10.6）。
      this.audit("handoff-spawn-error", { handoffId, error: String(error) });
      return store.transition(handoffId, "failed", { statusReason: "spawn-error" });
    }

    // ── accepted→running（executor lease；§10.2） ───────────────────────
    // spawn 已成功但 accepted→running 可合法失败：并发 sweep 已将超 TTL 的
    // accepted 转 cancelled(expired)（转换表允许 accepted→cancelled，此处
    // 抛 HandoffTransitionError），或锁等待超时抛 HandoffLockTimeoutError。
    // 任一情况都必须强制回收已 spawn 的子进程，否则它带着任务文件（可能含
    // writeGrant 解锁的写工具）继续写目标 workspace 且无任何回收路径。
    const leaseTtlMs = this.deps.config.leaseTtlMs;
    try {
      store.transition(handoffId, "running", {
        executor: {
          pid: handle.pid,
          host: this.hostname,
          startedAt: nowSingaporeIso(this.clock()),
          leaseExpiresAt: nowSingaporeIso(this.clock() + leaseTtlMs),
        },
      });
    } catch (error) {
      this.audit("handoff-running-transition-failed", { handoffId, error: String(error) });
      try {
        await handle.kill();
      } catch (killError) {
        this.audit("handoff-orphan-kill-failed", { handoffId, error: String(killError) });
      }
      throw error;
    }
    const renewTimer = setInterval(
      () => {
        try {
          store.renewLease(handoffId, nowSingaporeIso(this.clock() + leaseTtlMs));
        } catch {
          // 续期失败不致命：孤儿回收兜底。
        }
      },
      Math.max(1_000, Math.floor(leaseTtlMs / 3)),
    );
    renewTimer.unref?.();

    // ── 事件消费（message／tool results／usage／stop／stderr／exit） ─────
    let aborted = false;
    let timedOut = false;
    const onAbort = (): void => {
      aborted = true;
      void handle.kill();
    };
    if (options.abortSignal) {
      if (options.abortSignal.aborted) onAbort();
      else options.abortSignal.addEventListener("abort", onAbort, { once: true });
    }
    // 注意：timeout 定时器不 unref——执行期间必须保活事件循环以保证
    // 超时→SIGTERM→SIGKILL 一定发生（finally 中 clearTimeout）。
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      void handle.kill();
    }, envelope.timeoutMs);

    const messages: string[] = [];
    const stderrChunks: string[] = [];
    const eventLog: string[] = [];
    let usage: HandoffUsage | null = null;
    let stopReason: string | null = null;
    let exitCode: number | null = null;
    try {
      for await (const event of handle.events) {
        eventLog.push(JSON.stringify(event));
        switch (event.type) {
          case "message":
            messages.push(event.text);
            break;
          case "stderr":
            stderrChunks.push(event.chunk);
            break;
          case "usage":
            usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
            break;
          case "stop":
            stopReason = event.reason;
            break;
          case "exit":
            exitCode = event.exitCode;
            break;
          case "tool-result":
            break;
        }
      }
    } finally {
      clearInterval(renewTimer);
      clearTimeout(timeoutTimer);
      if (options.abortSignal) options.abortSignal.removeEventListener("abort", onAbort);
    }

    // ── 诊断附件（目标 workspace 私有；目录 0700、文件 0600，§11.5） ─────
    const stderrText = stderrChunks.join("");
    this.writeArtifacts(envelope, eventLog, stderrText);

    // ── 终态判定（§10.6 权威表顺序） ────────────────────────────────────
    if (aborted) {
      // 用户取消：即使 SIGTERM/SIGKILL 导致非零退出码也归 cancelled(user-abort)。
      this.audit("handoff-user-abort", { handoffId, exitCode });
      return store.transition(handoffId, "cancelled", { statusReason: "user-abort" });
    }
    if (timedOut) {
      this.audit("handoff-timeout", { handoffId, timeoutMs: envelope.timeoutMs, exitCode });
      return store.transition(handoffId, "failed", { statusReason: "timeout" });
    }
    if (
      exitCode === WORKSPACE_MISMATCH_EXIT_CODE ||
      stderrText.includes(WORKSPACE_MISMATCH_MARKER)
    ) {
      this.audit("handoff-workspace-mismatch", { handoffId, exitCode });
      return store.transition(handoffId, "failed", { statusReason: "workspace-mismatch" });
    }
    if (exitCode === 0) {
      const candidate = extractReportCandidate(messages);
      const validation = validateReportBack(envelope, candidate, {
        exitCode,
        usage,
        epochMs: this.clock(),
      });
      if (!validation.ok) {
        // 退出码 0 但回传缺失／非法：failed(report-invalid)，差异即证据（§10.6）。
        this.writeReportDiff(envelope, validation.diffs);
        this.audit("handoff-report-invalid", { handoffId, diffs: validation.diffs.slice(0, 5) });
        return store.transition(handoffId, "failed", { statusReason: "report-invalid" });
      }
      this.audit("handoff-completed", {
        handoffId,
        exitCode,
        stopReason,
        usage,
      });
      return store.transition(handoffId, "completed", {
        statusReason: null,
        result: validation.result,
      });
    }
    // 其余非零退出：failed，保存诊断，绝不标 completed（§16）。
    this.audit("handoff-child-failed", {
      handoffId,
      exitCode,
      stopReason,
      stderrTail: stderrText.slice(-500),
    });
    return store.transition(handoffId, "failed", { statusReason: "error" });
  }

  private writeArtifacts(
    envelope: HandoffEnvelope,
    eventLog: readonly string[],
    stderrText: string,
  ): void {
    try {
      const dir = this.deps.store.artifactsDir(envelope.toWorkspaceId, envelope.handoffId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, "events.ndjson"), `${eventLog.join("\n")}\n`, { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "stderr.log"), stderrText, { mode: 0o600 });
    } catch (error) {
      this.audit("handoff-artifacts-write-failed", {
        handoffId: envelope.handoffId,
        error: String(error),
      });
    }
  }

  private writeReportDiff(envelope: HandoffEnvelope, diffs: readonly string[]): void {
    try {
      const dir = this.deps.store.artifactsDir(envelope.toWorkspaceId, envelope.handoffId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dir, "report-diff.json"),
        `${JSON.stringify({ diffs }, null, 2)}\n`,
        { mode: 0o600 },
      );
    } catch {
      // 诊断附件写失败已在 writeArtifacts 审计路径覆盖。
    }
  }
}
