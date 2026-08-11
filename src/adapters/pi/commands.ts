/**
 * 用户命令注册（02-架构方案 §6.10 十一条命令，03-完整开发计划 Phase 6
 * 工作项 6）。
 *
 * 交互命令承担需要用户确认和可视化 diff 的操作；print／JSON 模式没有
 * 交互 UI 时，所有需要确认的动作不得执行写入（ConfirmationPort fail
 * closed）。协作命令（/memory-agents、/memory-handoff、/memory-inbox）
 * 按 Phase 6 工作项 5 注册占位说明，完整实现延至 Phase 7。
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { renderContextPreview } from "../../core/services/composer.js";
import { planRebind, confirmRebind } from "../../core/services/resolver-rebind.js";
import { createFsResolverEnv } from "../../storage/registry/resolver-env.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";
import { buildDoctorReport } from "./doctor.js";
import { STATUS_KEY } from "./pi-ports.js";

export interface CommandWiring {
  readonly getRuntime: () => WorkspaceMemoryRuntime | null;
  readonly confirmationPort: import("../../core/ports/index.js").ConfirmationPort;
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
      if (runtime.writesBlocked || !runtime.workspaceId || !runtime.governance) {
        ctx.ui.notify(`无法执行：${runtime.writesBlockedReason ?? "workspace 未绑定"}`, "error");
        return;
      }
      const workspaceId = runtime.workspaceId;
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
      if (runtime.writesBlocked || !runtime.workspaceId || !runtime.governance) {
        ctx.ui.notify(`无法执行：${runtime.writesBlockedReason ?? "workspace 未绑定"}`, "error");
        return;
      }
      const workspaceId = runtime.workspaceId;
      const choice = await ctx.ui.select("选择要整理的层/文件", [
        "workspace/MEMORY.md",
        "workspace/DECISIONS.md",
        "master/MEMORY.md（仅生成待确认提案）",
      ]);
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
            workspaceId,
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
        ctx.ui.notify("Registry 不可用或 workspace 未解析", "error");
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

  // ── 协作命令（Phase 7 占位；不执行任何写入） ─────────────────────────
  const phase7 = (name: string, description: string): void => {
    pi.registerCommand(name, {
      description: `${description}（Phase 7 交付）`,
      handler: async (_args, ctx) => {
        ctx.ui.notify(
          `/${name} 属跨 Agent 协作面（agents/handoff/inbox），在 Phase 7 交付；本阶段未启用，未执行任何操作`,
          "warning",
        );
      },
    });
  };
  phase7("memory-agents", "列出公开 Agent profile");
  phase7("memory-handoff", "编辑最小任务包并确认目标");
  phase7("memory-inbox", "列出待审 proposal 与待处理 handoff");
}
