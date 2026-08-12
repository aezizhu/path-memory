/**
 * 用户命令注册（02-架构方案 §6.10 十一条命令，03-完整开发计划 Phase 6
 * 工作项 6）。
 *
 * 交互命令承担需要用户确认和可视化 diff 的操作；print／JSON 模式没有
 * 交互 UI 时，所有需要确认的动作不得执行写入（ConfirmationPort fail
 * closed）。协作命令（/memory-agents、/memory-handoff、/memory-inbox）
 * 为 Phase 7 完整实现：handoff 的 pending→accepted 仅可由用户在此确认
 * 触发（02-架构方案 §10.6），writeGrant 逐工具确认签发（§10.3）。
 */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { MASTER_SCOPE_ID } from "../../core/domain/ids.js";
import { renderContextPreview } from "../../core/services/composer.js";
import { planRebind, confirmRebind } from "../../core/services/resolver-rebind.js";
import { createFsResolverEnv } from "../../storage/registry/resolver-env.js";
import { nowSingaporeIso } from "../../storage/registry/atomic-file.js";
import { createHandoff } from "../../collaboration/handoff-service.js";
import { HandoffBusyError } from "../../collaboration/broker.js";
import { WRITE_TOOL_NAMES } from "../../collaboration/handoff-protocol.js";
import type { HandoffEnvelope } from "../../core/domain/handoff.js";
import type { AgentExecutorPort } from "../../core/ports/agent-executor-port.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";
import { buildDoctorReport } from "./doctor.js";
import { STATUS_KEY } from "./pi-ports.js";
import {
  boundaryForTarget,
  buildCollab,
  listPublicAgents,
  resolveTargetWorkspace,
} from "./collab-wiring.js";

export interface CommandWiring {
  readonly getRuntime: () => WorkspaceMemoryRuntime | null;
  readonly confirmationPort: import("../../core/ports/index.js").ConfirmationPort;
  /** 测试注入的子进程执行器；生产缺省 PiAgentExecutor（§10.3）。 */
  readonly executor?: AgentExecutorPort;
}

/** §6.10 全部 11 条命令名（注册断言与测试用）。 */
export const MEMORY_COMMANDS = [
  "memory-status",
  "memory-init",
  "memory-agents",
  "memory-promote",
  "memory-forget",
  "memory-restore",
  "memory-rebind",
  "memory-handoff",
  "memory-doctor",
  "memory-inbox",
  "memory-preview-context",
] as const;

/** 长文本报告经 sendMessage 展示（进入 transcript；一句话用 notify）。 */
function report(pi: ExtensionAPI, content: string): void {
  pi.sendMessage({ customType: "workspace-memory", content, display: true });
}

function refreshFooter(runtime: WorkspaceMemoryRuntime, ctx: ExtensionCommandContext): void {
  const s = runtime.statusSnapshot();
  try {
    ctx.ui.setStatus(
      STATUS_KEY,
      `Agent: ${s.agentName} · memory ${s.layers} · rev ${s.revision} · ${s.health}`,
    );
  } catch {
    // 无 footer 宿主忽略。
  }
}

function requireRuntime(
  wiring: CommandWiring,
  ctx: ExtensionCommandContext,
): WorkspaceMemoryRuntime | null {
  const runtime = wiring.getRuntime();
  if (!runtime || !runtime.available) {
    ctx.ui.notify(
      `workspace memory unavailable：${runtime?.fatalError ?? "runtime 未初始化"}`,
      "error",
    );
    return null;
  }
  return runtime;
}

/** 交互能力守卫：确认类命令在无 UI 模式直接 fail closed。 */
function requireInteractive(ctx: ExtensionCommandContext, what: string): boolean {
  if (ctx.hasUI) return true;
  ctx.ui.notify(`${what} 需要交互确认；当前模式（${ctx.mode}）fail closed，未执行任何写入`, "error");
  return false;
}

export function registerMemoryCommands(pi: ExtensionAPI, wiring: CommandWiring): void {
  // ── /memory-status ────────────────────────────────────────────────────
  pi.registerCommand("memory-status", {
    description: "当前 Agent、层级、revision 与健康状态",
    handler: async (_args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      const s = runtime.statusSnapshot();
      const revisions = runtime.currentRevisions();
      const lines = [
        "# /memory-status",
        `- Agent：${s.agentName}`,
        `- workspace：${runtime.workspaceId ?? "（未绑定）"}（${runtime.resolved?.matchedBy ?? "-"}）`,
        `- root：${runtime.resolved?.rootPath ?? "-"}`,
        `- 层级：${s.layers}`,
        `- revision：master ${revisions.master ?? "?"} · workspace ${revisions.workspace ?? "?"}`,
        `- 健康：${s.health}`,
        `- 模式：${runtime.host.mode}（确认能力：${runtime.confirmationCapable() ? "有" : "无——高危操作 fail closed"}）`,
        ...(runtime.writesBlocked ? [`- 写路径封锁：${runtime.writesBlockedReason}`] : []),
        ...(runtime.degradedReasons.length > 0
          ? ["- degraded 原因：", ...runtime.degradedReasons.map((r) => `  - ${r}`)]
          : []),
      ];
      report(pi, lines.join("\n"));
      refreshFooter(runtime, ctx);
    },
  });

  // ── /memory-init ──────────────────────────────────────────────────────
  pi.registerCommand("memory-init", {
    description: "命名 Agent 并初始化中央存储骨架（交互确认）",
    handler: async (args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      if (!requireInteractive(ctx, "/memory-init")) return;
      if (runtime.writesBlocked || !runtime.registry || !runtime.workspaceId) {
        ctx.ui.notify(`无法初始化：${runtime.writesBlockedReason ?? "workspace 未绑定"}`, "error");
        return;
      }
      const workspaceId = runtime.workspaceId;
      const current = runtime.agentName();
      const agentName =
        args.trim() || (await ctx.ui.input("Agent 名称（公开投影字段）", current)) || current;
      const displayName = (await ctx.ui.input("显示名", agentName)) || agentName;
      const publicRole = (await ctx.ui.input("公开职责（一句话）", "")) ?? "";

      // 骨架：config.json＋master＋workspace 内容文件（幂等）。
      const { ensureCentralConfig } = await import("./central-config.js");
      ensureCentralConfig(runtime.storageRoot);
      runtime.masterStore!.ensureMaster();
      runtime.workspaceStore!.ensureWorkspace(workspaceId, {
        agentName,
        displayName,
        publicRole,
        state: "active",
      });
      // 两步投影协议（§6.3）：workspace 层为权威，Registry 为派生投影。
      const identityMarkdown = [
        "# 工作区身份",
        "",
        `- agentName: ${agentName}`,
        `- displayName: ${displayName}`,
        `- publicRole: ${publicRole}`,
        "",
      ].join("\n");
      const { meta } = runtime.registry.updateIdentity(workspaceId, {
        agentName,
        displayName,
        publicRole,
        identityMarkdown,
      });
      report(
        pi,
        [
          "# /memory-init 完成",
          `- workspace：${workspaceId}`,
          `- Agent：${agentName}（${displayName}）`,
          `- 公开职责：${publicRole || "（未设置）"}`,
          `- revision：${meta.revision} · identityRevision：${meta.identityRevision}`,
        ].join("\n"),
      );
      refreshFooter(runtime, ctx);
    },
  });

  // ── /memory-promote ───────────────────────────────────────────────────
  pi.registerCommand("memory-promote", {
    description: "列出待审 proposal 并以 diff＋确认应用",
    handler: async (args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      if (!requireInteractive(ctx, "/memory-promote")) return;
      // master-only（no-workspace）会话：master 目标 proposal 锚定
      // MASTER_SCOPE_ID（与工具面 write/propose/forget(master) 落点同锚）。
      const anchorId = runtime.workspaceId ?? (runtime.noWorkspace ? MASTER_SCOPE_ID : null);
      if (runtime.writesBlocked || !anchorId || !runtime.governance) {
        ctx.ui.notify(`无法执行：${runtime.writesBlockedReason ?? "workspace 未绑定"}`, "error");
        return;
      }
      const workspaceId = anchorId;
      const pending = runtime.proposalStore!.list(workspaceId, { status: "pending" });
      if (pending.length === 0) {
        ctx.ui.notify("没有待审 proposal", "info");
        return;
      }
      let proposalId = args.trim();
      if (!proposalId) {
        const choice = await ctx.ui.select(
          "选择要应用的 proposal",
          pending.map((p) => `${p.proposalId} · ${p.kind} · ${p.title}`),
        );
        if (!choice) return;
        proposalId = choice.split(" · ")[0]!;
      }
      const result = await runtime.governance.applyProposal(workspaceId, proposalId);
      if (result.ok) {
        report(
          pi,
          `proposal ${proposalId} 已应用：outcome=${result.outcome} revision=${result.revision ?? "-"} backupId=${result.backupId ?? "-"}`,
        );
      } else {
        ctx.ui.notify(`proposal 未应用：${result.error}`, "error");
      }
      refreshFooter(runtime, ctx);
    },
  });

  // ── /memory-forget ────────────────────────────────────────────────────
  pi.registerCommand("memory-forget", {
    description: "可恢复删除（显示影响范围并确认；master 仅生成提案）",
    handler: async (_args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      if (!requireInteractive(ctx, "/memory-forget")) return;
      // master-only（no-workspace）会话仍可发起 forget(master) 提案（锚定
      // MASTER_SCOPE_ID，governance 内落锚）；工作区选项仅在绑定时提供。
      if (runtime.writesBlocked || !runtime.governance || (!runtime.workspaceId && !runtime.noWorkspace)) {
        ctx.ui.notify(`无法执行：${runtime.writesBlockedReason ?? "workspace 未绑定"}`, "error");
        return;
      }
      const workspaceId = runtime.workspaceId;
      const choice = await ctx.ui.select(
        "选择要整理的层/文件",
        workspaceId
          ? [
              "workspace/MEMORY.md",
              "workspace/DECISIONS.md",
              "master/MEMORY.md（仅生成待确认提案）",
            ]
          : ["master/MEMORY.md（仅生成待确认提案）"],
      );
      if (!choice) return;
      const layers = runtime.loadLayers();
      const isMaster = choice.startsWith("master/");
      const current = isMaster
        ? layers.master?.memory.content
        : choice.includes("MEMORY")
          ? layers.workspace?.memory.content
          : layers.workspace?.decisions.content;
      if (current === undefined || current === null) {
        ctx.ui.notify("目标层 degraded，无法编辑（不折叠为空记忆）", "error");
        return;
      }
      const edited = await ctx.ui.editor("删除要遗忘的内容后保存（其余保留）", current);
      if (edited === undefined) return;
      const reason =
        (await ctx.ui.input("删除原因（进审计）", "user requested forget")) ?? "user requested forget";
      const revisions = runtime.currentRevisions();
      const result = isMaster
        ? await runtime.governance.forgetMaster({
            workspaceId,
            fileName: "MEMORY.md",
            newContent: edited,
            baseRevision: revisions.master ?? 0,
            reason,
          })
        : await runtime.governance.forgetWorkspace({
            // workspace 选项仅在绑定时提供（见上方 select 分支）。
            workspaceId: workspaceId!,
            fileName: choice.includes("MEMORY") ? "MEMORY.md" : "DECISIONS.md",
            newContent: edited,
            baseRevision: revisions.workspace ?? 0,
            reason,
          });
      if (result.ok) {
        report(
          pi,
          result.outcome === "proposal-created"
            ? `forget(master) 已生成待确认 proposal：${result.proposalId}（经 /memory-promote 应用）`
            : `forget 完成：revision=${result.revision} backupId=${result.backupId}（可经 /memory-restore 恢复）`,
        );
      } else {
        ctx.ui.notify(`forget 未执行：${result.error}`, "error");
      }
      refreshFooter(runtime, ctx);
    },
  });

  // ── /memory-restore ───────────────────────────────────────────────────
  pi.registerCommand("memory-restore", {
    description: "列出可恢复的 forget 备份并确认恢复（forget 的逆操作）",
    handler: async (args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      if (!requireInteractive(ctx, "/memory-restore")) return;
      if (runtime.writesBlocked || !runtime.governance) {
        ctx.ui.notify(`无法执行：${runtime.writesBlockedReason ?? "runtime 不可写"}`, "error");
        return;
      }
      const backups = runtime.governance.listRestorableBackups({});
      if (backups.length === 0) {
        ctx.ui.notify("没有可恢复的备份", "info");
        return;
      }
      let backupId = args.trim();
      if (!backupId) {
        const choice = await ctx.ui.select(
          "选择要恢复的备份",
          backups
            .slice(0, 20)
            .map((b) => `${b.backupId} · ${b.layer}/${b.fileName} · ${b.kind} · ${b.createdAt}`),
        );
        if (!choice) return;
        backupId = choice.split(" · ")[0]!;
      }
      const backup = runtime.governance.backups.read(backupId);
      const revisions = runtime.currentRevisions();
      const result = await runtime.governance.restore({
        backupId,
        baseRevision: (backup?.layer === "master" ? revisions.master : revisions.workspace) ?? 0,
        reason: `user restore via /memory-restore`,
      });
      if (result.ok) {
        report(pi, `restore 完成：revision=${result.revision}（恢复自 ${backupId}）`);
      } else {
        ctx.ui.notify(`restore 未执行：${result.error}`, "error");
      }
      refreshFooter(runtime, ctx);
    },
  });

  // ── /memory-rebind ────────────────────────────────────────────────────
  pi.registerCommand("memory-rebind", {
    description: "处理移动/路径冲突：确认后把 workspace 重绑定到新路径",
    handler: async (args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      if (!requireInteractive(ctx, "/memory-rebind")) return;
      if (!runtime.registry || !runtime.resolved) {
        ctx.ui.notify(
          runtime.noWorkspace
            ? "当前为 master-only 模式（cwd 为禁止根：家目录／文件系统根），无工作区可操作"
            : "Registry 不可用或 workspace 未解析",
          "error",
        );
        return;
      }
      const workspaceId = runtime.resolved.workspaceId;
      const newPath = args.trim() || runtime.resolved.rootPath;
      const doc = runtime.registry.load();
      const plan = planRebind(doc, workspaceId, newPath, createFsResolverEnv());
      if (!plan.ok) {
        ctx.ui.notify(`rebind dry-run 失败：${plan.reason}`, "error");
        return;
      }
      const decision = await confirmRebind(plan.plan, wiring.confirmationPort);
      if (decision.outcome !== "approved") {
        ctx.ui.notify(
          `rebind 未执行：${decision.outcome === "denied" ? decision.reason : "已转 proposal"}`,
          "warning",
        );
        return;
      }
      const applied = runtime.registry.applyRebind(plan.plan);
      if (applied.ok) {
        report(
          pi,
          [
            "# /memory-rebind 完成",
            `- workspace：${workspaceId}`,
            `- ${plan.plan.fromPath} → ${plan.plan.toPath}`,
            "- 重启 session（/new 或重新启动 Pi）以按新路径重新绑定。",
          ].join("\n"),
        );
      } else {
        ctx.ui.notify(`rebind 应用失败：${applied.reason}（重新运行 /memory-rebind）`, "error");
      }
    },
  });

  // ── /memory-doctor ────────────────────────────────────────────────────
  pi.registerCommand("memory-doctor", {
    description: "只读诊断：路径解析、revision、锁、权限、审计事件",
    handler: async (_args, ctx) => {
      const runtime = wiring.getRuntime();
      if (!runtime) {
        ctx.ui.notify("workspace memory runtime 未初始化（memory unavailable）", "error");
        return;
      }
      report(pi, buildDoctorReport(runtime));
      if (runtime.available) refreshFooter(runtime, ctx);
    },
  });

  // ── /memory-preview-context ───────────────────────────────────────────
  pi.registerCommand("memory-preview-context", {
    description: "只读预览当前注入上下文与预算占用",
    handler: async (args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      report(pi, renderContextPreview(runtime.previewInput(args.trim())));
    },
  });

  // ── /memory-agents（§6.10：只列公开 Agent profile） ───────────────────
  pi.registerCommand("memory-agents", {
    description: "列出公开 Agent profile（仅 FR-12 公开投影字段）",
    handler: async (_args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      const agents = listPublicAgents(runtime);
      if (agents.length === 0) {
        ctx.ui.notify("公开 Agent 目录为空（尚无已注册 workspace）", "info");
        return;
      }
      report(
        pi,
        [
          "# /memory-agents（公开 profile；私有 memory 不在此列）",
          ...agents.map((a) =>
            [
              `- ${a.agentName}（${a.displayName}）`,
              `  - workspace：${a.workspaceId}${a.workspaceId === runtime.workspaceId ? "（当前）" : ""}`,
              `  - 职责：${a.publicRole || "（未设置）"}`,
              `  - 状态：${a.state} · 创建 ${a.createdAt} · 最近 ${a.lastSeenAt}`,
            ].join("\n"),
          ),
        ].join("\n"),
      );
    },
  });

  // ── /memory-handoff（§6.10：编辑最小任务包并确认目标） ────────────────
  pi.registerCommand("memory-handoff", {
    description: "编辑最小任务包、确认目标并执行跨 Agent handoff",
    handler: async (args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      if (!requireInteractive(ctx, "/memory-handoff")) return;
      if (runtime.writesBlocked || !runtime.workspaceId || !runtime.registry) {
        ctx.ui.notify(`无法执行：${runtime.writesBlockedReason ?? "workspace 未绑定"}`, "error");
        return;
      }
      const fromWorkspaceId = runtime.workspaceId;
      const collab = buildCollab(runtime, wiring.executor);
      if (!collab.config.enabled) {
        ctx.ui.notify("协作面已在配置中关闭（collaboration.enabled=false）", "error");
        return;
      }

      // 目标选择（排除自身；只展示公开字段）。
      const candidates = listPublicAgents(runtime).filter(
        (a) => a.workspaceId !== fromWorkspaceId && a.state === "active",
      );
      if (candidates.length === 0) {
        ctx.ui.notify("没有可用的目标 Agent（其他 active workspace）", "info");
        return;
      }
      let to = args.trim();
      if (!to) {
        const choice = await ctx.ui.select(
          "选择目标 Agent",
          candidates.map((a) => `${a.agentName} · ${a.workspaceId}`),
        );
        if (!choice) return;
        to = choice.split(" · ")[1]!;
      }
      const target = resolveTargetWorkspace(runtime, to);
      if (!target.ok) {
        ctx.ui.notify(target.error, "error");
        return;
      }

      // 最小任务包编辑。
      const task = (await ctx.ui.input("任务正文（最小任务包）", "")) ?? "";
      if (task.trim().length === 0) {
        ctx.ui.notify("任务正文为空，未创建 handoff", "warning");
        return;
      }
      const context = (await ctx.ui.input("最小必要上下文摘要（可空）", "")) ?? "";
      const criteriaRaw = (await ctx.ui.input("success criteria（分号分隔，至少一条）", "")) ?? "";
      const successCriteria = criteriaRaw
        .split(";")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
      const referencesRaw = (await ctx.ui.input("参考文件路径（分号分隔，可空）", "")) ?? "";
      const references = referencesRaw
        .split(";")
        .map((r) => r.trim())
        .filter((r) => r.length > 0);
      const toolsRaw =
        (await ctx.ui.input("工具 allowlist（逗号分隔）", collab.config.defaultTools.join(","))) ??
        collab.config.defaultTools.join(",");
      const allowedTools = toolsRaw
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);

      const creation = await createHandoff(
        {
          fromWorkspaceId,
          toWorkspaceId: target.workspaceId,
          task,
          context,
          references,
          successCriteria,
          allowedTools,
          parentId: null,
          depth: 0,
        },
        {
          store: collab.store,
          config: collab.config,
          targetExists: (id) => runtime.registry!.load().workspaces[id] !== undefined,
          boundary: boundaryForTarget(runtime, target.workspaceId),
          // §10.3 第 2 层：越界 reference 由用户逐条批准。
          approveEscape: async (reference, canonical) =>
            (
              await wiring.confirmationPort.confirm({
                action: "approve-reference-escape",
                title: "reference 越出目标 workspace root",
                detail: `${reference}\n→ ${canonical}\n允许目标 Agent 读取该路径？`,
                diff: null,
              })
            ).outcome === "approved",
        },
      );
      if (!creation.ok) {
        ctx.ui.notify(`handoff 未创建：[${creation.rejection.code}] ${creation.rejection.message}`, "error");
        return;
      }
      const handoffId = creation.envelope.handoffId;
      if (creation.deduplicated) {
        ctx.ui.notify(`命中 idempotency 去重窗口，复用既有 handoff ${handoffId}`, "warning");
      }

      // 写工具授权（§10.3：交互 UI 逐个确认，签发一次性 writeGrant）。
      const requestedWriteTools = allowedTools.filter((t) => WRITE_TOOL_NAMES.includes(t));
      if (requestedWriteTools.length > 0) {
        const granted: string[] = [];
        for (const tool of requestedWriteTools) {
          const decision = await wiring.confirmationPort.confirm({
            action: "grant-handoff-write",
            title: `授予写工具：${tool}`,
            detail: `handoff ${handoffId} → workspace ${target.workspaceId}\n授予后目标 Agent 可在其项目内使用 ${tool}（Master 始终不可写）`,
            diff: null,
          });
          if (decision.outcome === "approved") granted.push(tool);
        }
        if (granted.length > 0) {
          const nowMs = Date.now();
          collab.store.attachWriteGrant(handoffId, {
            grantId: randomUUID(),
            handoffId,
            tools: granted,
            issuedAt: nowSingaporeIso(nowMs),
            expiresAt: nowSingaporeIso(nowMs + collab.config.writeGrantTtlMs),
          });
        }
      }

      await acceptAndExecute(pi, ctx, wiring, runtime, handoffId);
    },
  });

  // ── /memory-inbox（§6.10：待审 proposal＋待处理 handoff） ─────────────
  pi.registerCommand("memory-inbox", {
    description: "列出待审 proposal 与待处理 handoff；确认后执行",
    handler: async (args, ctx) => {
      const runtime = requireRuntime(wiring, ctx);
      if (!runtime) return;
      const collab = buildCollab(runtime, wiring.executor);
      // 回收扫描（孤儿／TTL／索引修正／保留期归档）任何进程可执行（§10.5）。
      const sweep = collab.store.sweep();
      const archived = collab.store.sweepRetention();
      const pendingHandoffs = collab.store.list({ status: "pending" });
      const active = collab.store
        .list()
        .filter((h) => h.status === "accepted" || h.status === "running");
      const proposals =
        runtime.workspaceId && runtime.proposalStore
          ? runtime.proposalStore.list(runtime.workspaceId, { status: "pending" })
          : [];

      const lines = [
        "# /memory-inbox",
        `- 待处理 handoff：${pendingHandoffs.length} · 进行中：${active.length}`,
        `- 待审 proposal：${proposals.length}（用 /memory-promote 处理）`,
        ...(sweep.expired.length > 0 ? [`- TTL 过期转 cancelled(expired)：${sweep.expired.length}`] : []),
        ...(sweep.orphaned.length > 0 ? [`- 孤儿回收转 failed(orphaned)：${sweep.orphaned.length}`] : []),
        ...(archived.length > 0 ? [`- 保留期到期归档：${archived.length}`] : []),
        ...pendingHandoffs.map(
          (h) =>
            `- [pending] ${h.handoffId} · ${h.fromWorkspaceId.slice(0, 8)}→${h.toWorkspaceId.slice(0, 8)} · ${h.task.slice(0, 80)}`,
        ),
        ...proposals.map((p) => `- [proposal] ${p.proposalId} · ${p.kind} · ${p.title}`),
      ];
      report(pi, lines.join("\n"));

      if (pendingHandoffs.length === 0) return;
      if (!ctx.hasUI) {
        // 非交互模式：只列出，绝不触发 accepted（§10.6 fail closed）。
        ctx.ui.notify("当前模式无交互 UI：handoff 保持 pending，未执行任何操作", "warning");
        return;
      }
      let handoffId = args.trim();
      if (!handoffId) {
        const choice = await ctx.ui.select("选择要处理的 handoff（Esc 跳过）", [
          ...pendingHandoffs.map((h) => `${h.handoffId} · ${h.task.slice(0, 60)}`),
        ]);
        if (!choice) return;
        handoffId = choice.split(" · ")[0]!;
      }
      if (!pendingHandoffs.some((h) => h.handoffId === handoffId)) {
        ctx.ui.notify(`不是待处理的 pending handoff：${handoffId}`, "error");
        return;
      }
      await acceptAndExecute(pi, ctx, wiring, runtime, handoffId);
    },
  });
}

/**
 * pending→accepted（用户确认）→ broker 执行 → 终态汇报；completed 的
 * 结果摘要写入来源 workspace daily（§6.8：标注"模型生成、未验证"）。
 */
async function acceptAndExecute(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  wiring: CommandWiring,
  runtime: WorkspaceMemoryRuntime,
  handoffId: string,
): Promise<void> {
  const collab = buildCollab(runtime, wiring.executor);
  const acceptance = await collab.broker.accept(handoffId, wiring.confirmationPort);
  if (!acceptance.accepted) {
    ctx.ui.notify(`handoff 未执行（保持 ${acceptance.envelope.status}）：${acceptance.reason}`, "warning");
    return;
  }
  ctx.ui.notify(`handoff ${handoffId} 已确认，正在启动目标子进程…`, "info");
  let finalEnvelope: HandoffEnvelope;
  try {
    const signal = (ctx as unknown as { signal?: AbortSignal }).signal;
    finalEnvelope = await collab.broker.execute(handoffId, signal ? { abortSignal: signal } : {});
  } catch (error) {
    if (error instanceof HandoffBusyError) {
      ctx.ui.notify(`${error.message}；envelope 保持 accepted，可稍后重试 /memory-inbox`, "warning");
      return;
    }
    ctx.ui.notify(`handoff 执行异常：${String(error)}`, "error");
    return;
  }
  const resultLines = [
    "# handoff 结果",
    `- handoffId：${finalEnvelope.handoffId}`,
    `- 终态：${finalEnvelope.status}${finalEnvelope.statusReason ? `(${finalEnvelope.statusReason})` : ""}`,
  ];
  if (finalEnvelope.result) {
    resultLines.push(
      `- summary：${finalEnvelope.result.summary}`,
      `- exitCode：${finalEnvelope.result.exitCode}`,
      ...finalEnvelope.result.verdicts.map(
        (v) => `  - [${v.met ? "✓" : "✗"}] ${v.criterion} — ${v.evidence}`,
      ),
    );
  }
  report(pi, resultLines.join("\n"));

  // 结果摘要 → 来源 workspace daily（受信系统事件只写结构化元数据＋摘要）。
  if (finalEnvelope.status === "completed" && finalEnvelope.result && runtime.governance) {
    const date = nowSingaporeIso().slice(0, 10);
    const summary = [
      `## handoff ${finalEnvelope.handoffId} completed`,
      `- to: ${finalEnvelope.toWorkspaceId}`,
      `- summary: ${finalEnvelope.result.summary}`,
      `- verdicts: ${finalEnvelope.result.verdicts.filter((v) => v.met).length}/${finalEnvelope.result.verdicts.length} met`,
    ].join("\n");
    const write = await runtime.governance.writeDaily(
      finalEnvelope.fromWorkspaceId,
      date,
      summary,
      "model",
    );
    if (!write.ok) {
      ctx.ui.notify(`handoff 结果摘要写入 daily 失败：${write.error}`, "warning");
    }
  }
}
