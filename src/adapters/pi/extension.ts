/**
 * Pi 扩展入口（02-架构方案 §6.1／§12，03-完整开发计划 Phase 6）。
 *
 * 生命周期：
 * - session_start（startup/reload/new/resume/fork）：每次重建全新 runtime
 *  （§7.1——绝不沿用旧 extension instance 的缓存）；resolver → store
 *   validation → footer status；
 * - before_agent_start：`event.systemPrompt + overlay` 追加注入（绝不
 *   替换 Pi 系统提示）；核心前缀在安全 checkpoint 之间字节稳定（ADR-11）；
 * - session_shutdown：有限 flush＋清理 UI，不做高风险隐式写入、不无限
 *   阻塞退出；
 * - resources_discover：仅从中央目录贡献路径（workspace skills 预留）。
 *
 * 扩展异常不影响 Pi 本体：runtime 构建失败落 degraded/unavailable，
 * footer／doctor 明确 memory unavailable（§16）。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { WorkspaceMemoryRuntime } from "./runtime.js";
import { resolvePiStorageRoot } from "./storage-root.js";
import { PiConfirmation, PiContextHolder, PiHostContext, PiStatus } from "./pi-ports.js";
import { registerWorkspaceMemoryTool } from "./workspace-memory-tool.js";
import { registerMemoryCommands } from "./commands.js";
import {
  buildChildTaskOverlay,
  detectHandoffChild,
  enforceChildWorkspaceBinding,
  readChildTaskPacket,
  registerHandoffChildGuard,
} from "./handoff-child.js";

export default function workspaceMemoryExtension(pi: ExtensionAPI): void {
  const holder = new PiContextHolder();
  const hostContext = new PiHostContext(holder, process.cwd());
  const confirmation = new PiConfirmation(holder);
  const status = new PiStatus(holder);
  let runtime: WorkspaceMemoryRuntime | null = null;
  /** handoff 子进程模式下待注入的任务包（§10.3：正文经 0600 文件传递）。 */
  let childTaskPacket: string | null = null;

  const getRuntime = (): WorkspaceMemoryRuntime | null => runtime;

  // 工具与命令在扩展加载期注册一次；执行时经 getRuntime() 取当前会话
  // runtime（/reload、/new、/resume、/fork 后自然指向重建实例）。
  registerWorkspaceMemoryTool(pi, { getRuntime });
  registerMemoryCommands(pi, { getRuntime, confirmationPort: confirmation });
  // 工具层路径拒绝（三层数据边界第 1 层／AC-22）：仅 handoff 子进程生效。
  registerHandoffChildGuard(pi, { getRuntime });

  pi.on("session_start", async (event, ctx) => {
    holder.bind(ctx);
    const rootDecision = resolvePiStorageRoot();
    // 每个 session_start（含 reload/new/resume/fork）都重建 runtime（§12）。
    runtime = WorkspaceMemoryRuntime.create({
      storageRoot: rootDecision.storageRoot,
      cwd: ctx.cwd,
      host: hostContext,
      confirmation,
    });
    // handoff 子进程：先校验目标绑定（失配立即退出，§10.3／工作项 11），
    // 再读取任务文件供 before_agent_start 注入。
    const child = detectHandoffChild(process.env);
    if (child) {
      if (!enforceChildWorkspaceBinding(runtime, child)) return;
      childTaskPacket = readChildTaskPacket(child);
    }
    const snapshot = runtime.statusSnapshot();
    status.updateStatus(snapshot);
    if (!runtime.available) {
      status.notify("error", `workspace memory unavailable：${runtime.fatalError}`);
    } else if (snapshot.health !== "healthy") {
      // degraded 必达用户（§6.6：不能把读取失败当作空记忆静默吞掉）。
      const reasons = runtime.degradedReasons.slice(0, 3).join("；");
      status.notify(
        "warning",
        `workspace memory degraded（${event.reason}）：${reasons || "层读取失败，详见 /memory-doctor"}`,
      );
    }
  });

  pi.on("before_agent_start", async (event) => {
    if (!runtime) return undefined;
    runtime.lastUserPrompt = event.prompt;
    try {
      const overlay = runtime.overlayForTurn(event.prompt, { isSessionStart: false });
      // handoff 子进程：任务正文注入本会话上下文（模型不读任务文件，§10.3）。
      const taskSection = childTaskPacket ? `\n\n${buildChildTaskOverlay(childTaskPacket)}` : "";
      // 追加，不替换（§6.6 关键约束）。
      return { systemPrompt: `${event.systemPrompt}\n\n${overlay.text}${taskSection}` };
    } catch (error) {
      // 组装失败也不得静默：注入显式 degraded 声明（不伪造"已记住"）。
      return {
        systemPrompt:
          `${event.systemPrompt}\n\n# Workspace Memory Context\n\n` +
          `记忆注入失败（degraded）：${String(error)}\n` +
          "本 turn 未注入长期记忆；不得声称已加载或已记住任何内容。",
      };
    }
  });

  pi.on("session_shutdown", async (_event, _ctx) => {
    // 有限 flush＋UI 清理；绝不无限阻塞退出（Phase 6 工作项 3）。
    const current = runtime;
    runtime = null;
    try {
      status.clear();
      if (current) await current.dispose(2_000);
    } finally {
      holder.clear();
    }
  });

  pi.on("resources_discover", async () => {
    // 工作项 4：如未来启用 workspace skills，仅从中央目录贡献路径——
    // 绝不指向业务项目目录。
    const rootDecision = resolvePiStorageRoot();
    const skillsDir = path.join(rootDecision.storageRoot, "skills");
    try {
      if (fs.statSync(skillsDir).isDirectory()) {
        return { skillPaths: [skillsDir] };
      }
    } catch {
      // 中央 skills 目录不存在＝不贡献任何路径。
    }
    return {};
  });
}
