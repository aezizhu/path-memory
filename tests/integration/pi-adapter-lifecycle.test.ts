/**
 * PiHostAdapter 进程内生命周期集成测试（03-完整开发计划 Phase 6）。
 *
 * 以 fake ExtensionAPI／ExtensionContext 按 Pi 语义顺序驱动真实适配器
 * 代码（src/adapters/pi/**），覆盖：
 * - 注册面：workspace_memory 12 非协作动作＋§6.10 十一条命令＋footer；
 * - session_start → before_agent_start 注入（event.systemPrompt+overlay，
 *   不替换）；ADR-11 核心前缀字节稳定与 Master 变更受控刷新；
 * - 四模式确认矩阵在 Pi 原生适配路径的复验（Phase 5 工作项 10）；
 * - forget→restore 闭环、/reload／full-restart 语义、错误 cwd 隔离、
 *   session_shutdown 有限清理。
 *
 * 沙箱：PI_CODING_AGENT_DIR 指向 tmp/ 下临时 agent-home；启动前硬断言
 * 解析目录 ≠ ~/.pi/agent（绝不读写真实用户配置与记忆）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import workspaceMemoryExtension from "../../src/adapters/pi/extension.js";
import { NON_COLLAB_ACTIONS, WORKSPACE_MEMORY_TOOL_NAME } from "../../src/adapters/pi/workspace-memory-tool.js";
import { MEMORY_COMMANDS } from "../../src/adapters/pi/commands.js";
import { STATUS_KEY } from "../../src/adapters/pi/pi-ports.js";
import { MasterStore } from "../../src/core/services/master-store.js";
import { FakePi, makeFakeCtx } from "./fake-pi-harness.js";
import type { FakeCtxRecord } from "./fake-pi-harness.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX = path.join(HERE, "..", "..", "tmp", `sandbox-s6-lifecycle-${process.pid}`);
const AGENT_HOME = path.join(SANDBOX, "agent-home");
const STORAGE_ROOT = path.join(AGENT_HOME, "workspace-memory");
const WS_A = path.join(SANDBOX, "ws-A");
const WS_B = path.join(SANDBOX, "ws-B");

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

/** 提取注入的 overlay 部分（BASE 之后）。 */
function overlayOf(chained: string, base = "BASE-SYSTEM-PROMPT"): string {
  assert.ok(chained.startsWith(base), "systemPrompt 必须是追加而非替换");
  return chained.slice(base.length);
}

/** 核心前缀部分（检索段之前；ADR-11 字节稳定断言对象）。 */
function corePrefixOf(overlay: string): string {
  const idx = overlay.indexOf("## Relevant Retrieved Memories");
  assert.ok(idx > 0, "overlay 必须包含检索段标题");
  return overlay.slice(0, idx);
}

function seedMaster(marker: string): void {
  const store = new MasterStore(STORAGE_ROOT);
  store.ensureMaster();
  const load = store.load();
  assert.ok(load.ok, "master 应可读");
  const result = store.write({
    fileName: "USER.md",
    content: `# User\n\n${marker}\n`,
    baseRevision: load.value.manifest.revision,
    reason: "test seed",
  });
  assert.ok(result.ok, `master seed 写入应成功：${result.error}`);
}

describe("PiHostAdapter 生命周期（进程内集成）", () => {
  const pi = new FakePi();
  let tuiA: { ctx: ExtensionContext; record: FakeCtxRecord };
  let wsAId = "";

  before(() => {
    // 沙箱硬断言：解析出的 agent dir 绝不指向真实 ~/.pi/agent。
    fs.rmSync(SANDBOX, { recursive: true, force: true });
    fs.mkdirSync(AGENT_HOME, { recursive: true });
    fs.mkdirSync(WS_A, { recursive: true });
    fs.mkdirSync(WS_B, { recursive: true });
    // 各 workspace 独立 git root：避免 §6.2 第 5 步回落到本仓库 git root。
    for (const ws of [WS_A, WS_B]) {
      execFileSync("git", ["init", "-q"], { cwd: ws });
      fs.writeFileSync(path.join(ws, "README.md"), `marker for ${path.basename(ws)}\n`);
    }
    process.env.PI_CODING_AGENT_DIR = AGENT_HOME;
    const realAgentDir = path.resolve(os.homedir(), ".pi", "agent");
    assert.notEqual(path.resolve(AGENT_HOME), realAgentDir, "沙箱 agent dir 不得等于真实 ~/.pi/agent");
    // 扩展加载（工具与命令在加载期注册一次）。
    workspaceMemoryExtension(pi.api);
    tuiA = makeFakeCtx({ cwd: WS_A, mode: "tui" });
  });

  after(() => {
    delete process.env.PI_CODING_AGENT_DIR;
    fs.rmSync(SANDBOX, { recursive: true, force: true });
  });

  it("注册面：workspace_memory 十二个非协作动作＋十一条命令", () => {
    const tool = pi.tools.get(WORKSPACE_MEMORY_TOOL_NAME);
    assert.ok(tool, "workspace_memory 工具必须注册");
    assert.equal(NON_COLLAB_ACTIONS.length, 12);
    const schemaText = JSON.stringify(tool.parameters);
    for (const action of NON_COLLAB_ACTIONS) {
      assert.ok(schemaText.includes(`"${action}"`), `动作 ${action} 必须在参数 schema 中`);
    }
    for (const banned of ["agents", "handoff", "inbox"]) {
      assert.ok(
        !(NON_COLLAB_ACTIONS as readonly string[]).includes(banned),
        `协作动作 ${banned} 留 Phase 7`,
      );
    }
    assert.equal(MEMORY_COMMANDS.length, 11);
    for (const name of MEMORY_COMMANDS) {
      assert.ok(pi.commands.has(name), `命令 /${name} 必须注册`);
    }
  });

  it("session_start（tui）：runtime 构建、workspace 注册、footer 状态", async () => {
    await pi.emitSessionStart(tuiA.ctx, "startup");
    const footer = tuiA.record.statusUpdates.at(-1);
    assert.ok(footer && footer.key === STATUS_KEY, "footer 状态必须设置");
    assert.match(footer.text ?? "", /^Agent: .+ · memory .+ · rev \d+ · (healthy|degraded|error)$/);
    const registry = JSON.parse(
      fs.readFileSync(path.join(STORAGE_ROOT, "registry", "workspaces.json"), "utf-8"),
    ) as { workspaces: Record<string, { canonicalPath: string }> };
    const entries = Object.entries(registry.workspaces);
    assert.equal(entries.length, 1, "首个 session 注册唯一 workspace");
    wsAId = entries[0]![0];
    assert.equal(entries[0]![1].canonicalPath, fs.realpathSync(WS_A));
  });

  it("initialize 动作：master／workspace 骨架＋config.json（幂等）", async () => {
    const text = await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "initialize" }, tuiA.ctx);
    const envelope = JSON.parse(text) as { outcome: string; workspaceId: string };
    assert.equal(envelope.outcome, "initialized");
    assert.equal(envelope.workspaceId, wsAId);
    assert.ok(fs.existsSync(path.join(STORAGE_ROOT, "master", "USER.md")));
    assert.ok(fs.existsSync(path.join(STORAGE_ROOT, "config.json")));
    // 幂等：重复 initialize 不报错。
    await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "initialize" }, tuiA.ctx);
  });

  it("before_agent_start：event.systemPrompt + overlay 追加注入（不替换）", async () => {
    seedMaster("MASTER-MARKER-S6-V1");
    const chained = await pi.emitBeforeAgentStart(tuiA.ctx, "hello");
    const overlay = overlayOf(chained);
    assert.ok(overlay.includes("# Workspace Memory Context"), "必须注入记忆上下文标头");
    assert.ok(overlay.includes("MASTER-MARKER-S6-V1"), "必须注入 Master 实际内容");
    assert.ok(overlay.includes(wsAId), "每段必须附 workspace 来源");
    assert.match(overlay, /revision \d+/, "每段必须附 revision");
    assert.ok(overlay.includes("Master: Protected Principles"));
    assert.ok(overlay.includes("## Memory Boundaries"));
  });

  it("ADR-11：非 checkpoint turn 核心前缀字节稳定；Master 变更受控刷新", async () => {
    const first = corePrefixOf(overlayOf(await pi.emitBeforeAgentStart(tuiA.ctx, "prompt one")));
    const second = corePrefixOf(overlayOf(await pi.emitBeforeAgentStart(tuiA.ctx, "prompt two")));
    assert.equal(first, second, "无 Master 变更时核心前缀必须字节稳定（保护 prompt cache）");

    seedMaster("MASTER-MARKER-S6-V2");
    const third = corePrefixOf(overlayOf(await pi.emitBeforeAgentStart(tuiA.ctx, "prompt three")));
    assert.ok(third.includes("MASTER-MARKER-S6-V2"), "Master revision 变更后下一 turn 必须刷新");
    assert.notEqual(first, third);
  });

  it("首跑引导：新工作区（publicRole 空）注入工作区用途引导；主记忆已设则不问 user", async () => {
    // 主记忆此前已 seed（USER.md 非骨架）→ 不应触发 master 引导；
    // ws-A publicRole 从未设定 → 应触发工作区用途引导（非抢先，FR-03 v1.9）。
    const overlay = overlayOf(await pi.emitBeforeAgentStart(tuiA.ctx, "onboarding probe"));
    assert.ok(overlay.includes("## Onboarding"), "新工作区首回合必须注入引导段");
    assert.ok(overlay.includes("当前工作区尚未定义用途"), "必须顺带询问该 path 的用途");
    assert.ok(overlay.includes("首跑引导（非抢先）"), "引导必须声明非抢先");
    assert.ok(overlay.includes("先直接执行"), "有任务时必须任务优先");
    assert.ok(overlay.includes("回复末尾"), "只允许回复末尾顺带一提");
    assert.ok(!overlay.includes("本回合请先"), "抢先措辞必须移除");
    assert.ok(
      !overlay.includes("主记忆尚未设置用户资料"),
      "主记忆已 seed，不应重复询问用户资料",
    );
  });

  it("json 模式：需确认写入 fail closed；append＋明确用户意图放行", async () => {
    const jsonCtx = makeFakeCtx({ cwd: WS_A, mode: "json" });
    await pi.emitSessionStart(jsonCtx.ctx, "new");
    await pi.emitBeforeAgentStart(jsonCtx.ctx, "请记住：JSON-APPEND-MARKER 是关键事实");

    // overwrite 需要确认 → 非交互模式必须拒绝（fail closed），零写入。
    await assert.rejects(
      pi.callTool(
        WORKSPACE_MEMORY_TOOL_NAME,
        {
          action: "write",
          layer: "workspace",
          file: "MEMORY.md",
          content: "overwrite attempt\n",
          mutation: "overwrite",
          reason: "test overwrite in json mode",
        },
        jsonCtx.ctx,
      ),
      /非交互模式|fail closed|denied/,
    );
    const memoryPath = path.join(STORAGE_ROOT, "workspaces", wsAId, "MEMORY.md");
    assert.ok(!fs.readFileSync(memoryPath, "utf-8").includes("overwrite attempt"));

    // append＋明确用户记忆意图 → 允许（无需确认），写后回读验证。
    const text = await pi.callTool(
      WORKSPACE_MEMORY_TOOL_NAME,
      {
        action: "write",
        layer: "workspace",
        file: "MEMORY.md",
        content: "- JSON-APPEND-MARKER\n",
        mutation: "append",
        reason: "user explicitly asked to remember",
      },
      jsonCtx.ctx,
    );
    const envelope = JSON.parse(text) as {
      outcome: string;
      revision: number;
      readBackVerified: boolean;
      durability: string;
    };
    assert.equal(envelope.outcome, "written");
    assert.equal(envelope.readBackVerified, true);
    assert.ok(["full", "reduced"].includes(envelope.durability));
    assert.ok(fs.readFileSync(memoryPath, "utf-8").includes("JSON-APPEND-MARKER"));
  });

  it("模型自主长期写入只落 proposal（无明确用户记忆意图）", async () => {
    const jsonCtx = makeFakeCtx({ cwd: WS_A, mode: "json" });
    await pi.emitSessionStart(jsonCtx.ctx, "new");
    await pi.emitBeforeAgentStart(jsonCtx.ctx, "看看这个项目的构建脚本");
    const text = await pi.callTool(
      WORKSPACE_MEMORY_TOOL_NAME,
      {
        action: "write",
        layer: "workspace",
        file: "MEMORY.md",
        content: "- model guessed fact\n",
        mutation: "append",
        reason: "model observed something",
      },
      jsonCtx.ctx,
    );
    const envelope = JSON.parse(text) as { outcome: string; fileOrRecordId: string | null };
    assert.equal(envelope.outcome, "proposal-created");
    assert.ok(envelope.fileOrRecordId, "proposal id 必须返回");
    assert.ok(!fs.readFileSync(path.join(STORAGE_ROOT, "workspaces", wsAId, "MEMORY.md"), "utf-8").includes("model guessed fact"));
  });

  it("tui 模式：overwrite 经确认执行并强制备份；forget→restore 闭环", async () => {
    const tui = makeFakeCtx({ cwd: WS_A, mode: "tui", ui: { confirms: [true, true, true] } });
    await pi.emitSessionStart(tui.ctx, "resume");
    await pi.emitBeforeAgentStart(tui.ctx, "记住这份整理后的记忆");

    const before = fs.readFileSync(path.join(STORAGE_ROOT, "workspaces", wsAId, "MEMORY.md"), "utf-8");
    assert.ok(before.includes("JSON-APPEND-MARKER"));

    // forget（delete 语义）：确认＋备份，可恢复。
    const forgetText = await pi.callTool(
      WORKSPACE_MEMORY_TOOL_NAME,
      {
        action: "forget",
        layer: "workspace",
        file: "MEMORY.md",
        content: "# cleaned\n",
        reason: "user requested forget",
      },
      tui.ctx,
    );
    const forgot = JSON.parse(forgetText) as { outcome: string; data?: { backupId?: string } };
    assert.equal(forgot.outcome, "written");
    const backupId = forgot.data?.backupId;
    assert.ok(backupId, "forget 必须落备份");
    assert.ok(tui.record.confirmRequests.length >= 1, "forget 必须经确认");
    // 确认 UX（不可滚动确认框修复）：完整 diff 经 notify 进入可滚动对话流；
    // 确认控件本身不可滚动且弹出抢焦点——不得内联整块 diff（否则被截断），
    // 但必须内联一份有界的紧凑摘要，使用户无需上翻即可决策。
    const diffNotice = tui.record.notifications.find((n) => n.message.includes("── diff ──"));
    assert.ok(diffNotice, "完整 diff 必须经 notify 进入可滚动对话流（确认控件不可滚动）");
    const forgetConfirm = tui.record.confirmRequests.at(-1)!;
    assert.ok(!forgetConfirm.message.includes("── diff ──"), "确认控件消息不得内联整块 diff（否则被截断）");
    assert.ok(forgetConfirm.message.includes("变更摘要"), "确认控件必须内联紧凑变更摘要，使用户无需滚动即可决策");
    assert.ok(
      !fs.readFileSync(path.join(STORAGE_ROOT, "workspaces", wsAId, "MEMORY.md"), "utf-8").includes("JSON-APPEND-MARKER"),
    );

    // restore：forget 的逆操作（确认＋CAS）。
    const restoreText = await pi.callTool(
      WORKSPACE_MEMORY_TOOL_NAME,
      { action: "restore", backupId, reason: "user restore" },
      tui.ctx,
    );
    const restored = JSON.parse(restoreText) as { outcome: string };
    assert.equal(restored.outcome, "written");
    assert.ok(
      fs.readFileSync(path.join(STORAGE_ROOT, "workspaces", wsAId, "MEMORY.md"), "utf-8").includes("JSON-APPEND-MARKER"),
      "restore 后原内容必须回归",
    );
  });

  it("status／search／doctor 动作返回 §6.9 契约字段", async () => {
    const statusText = await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "status" }, tuiA.ctx);
    const status = JSON.parse(statusText) as Record<string, unknown>;
    for (const key of [
      "workspaceId",
      "layer",
      "revision",
      "readBackVerified",
      "durability",
      "needsConfirmation",
      "outcome",
    ]) {
      assert.ok(key in status, `status envelope 缺字段 ${key}`);
    }
    const searchText = await pi.callTool(
      WORKSPACE_MEMORY_TOOL_NAME,
      { action: "search", query: "JSON-APPEND-MARKER" },
      tuiA.ctx,
    );
    const search = JSON.parse(searchText) as { data: { items: Array<{ file: string; line: number }> } };
    assert.ok(search.data.items.length >= 1, "search 必须命中已写入内容");
    assert.ok(search.data.items[0]!.file.includes("MEMORY.md"));

    const doctorText = await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "doctor" }, tuiA.ctx);
    const doctor = JSON.parse(doctorText) as { data: { report: string } };
    for (const fragment of ["只读诊断", "lockMode", "workspace ID", "确认能力", "revision"]) {
      assert.ok(doctor.data.report.includes(fragment), `doctor 报告缺少：${fragment}`);
    }
  });

  it("/memory-status 与 /memory-doctor 命令输出；非交互命令 fail closed", async () => {
    const beforeCount = pi.sentMessages.length;
    await pi.runCommand("memory-status", "", tuiA.ctx);
    await pi.runCommand("memory-doctor", "", tuiA.ctx);
    const outputs = pi.sentMessages.slice(beforeCount).map((m) => m.content);
    assert.ok(outputs.some((o) => o.includes("/memory-status") && o.includes(wsAId)));
    assert.ok(outputs.some((o) => o.includes("/memory-doctor")));

    const jsonCtx = makeFakeCtx({ cwd: WS_A, mode: "json" });
    await pi.emitSessionStart(jsonCtx.ctx, "new");
    await pi.runCommand("memory-promote", "", jsonCtx.ctx);
    assert.ok(
      jsonCtx.record.notifications.some((n) => n.type === "error" && n.message.includes("fail closed")),
      "非交互模式确认类命令必须 fail closed",
    );
  });

  it("协作命令已实装（Phase 7）：不再是占位，/memory-agents 输出公开 profile", async () => {
    const tui = makeFakeCtx({ cwd: WS_A, mode: "tui" });
    await pi.emitSessionStart(tui.ctx, "resume");
    pi.sentMessages.length = 0;
    await pi.runCommand("memory-agents", "", tui.ctx);
    const output = pi.sentMessages.map((m) => m.content).join("\n");
    assert.ok(output.includes("/memory-agents"), "/memory-agents 必须输出公开 Agent 目录");
    // 占位提示不复存在（协作面完整交付细节由 tests/*/handoff-*.test.ts 覆盖）。
    const placeholderNotes = tui.record.notifications.filter((n) =>
      n.message.includes("本阶段未启用"),
    );
    assert.equal(placeholderNotes.length, 0);
  });

  it("错误 cwd 隔离：ws-B 绑定不同 workspace，不加载 ws-A 私有记忆", async () => {
    const tuiB = makeFakeCtx({ cwd: WS_B, mode: "tui" });
    await pi.emitSessionStart(tuiB.ctx, "startup");
    const chained = await pi.emitBeforeAgentStart(tuiB.ctx, "hello from B");
    const overlay = overlayOf(chained);
    const match = overlay.match(UUID_RE);
    assert.ok(match, "ws-B overlay 必须标注 workspace id");
    assert.notEqual(match![0], wsAId, "ws-B 必须绑定不同 workspace");
    assert.ok(!overlay.includes("JSON-APPEND-MARKER"), "ws-A 私有记忆绝不注入 ws-B");
    assert.ok(overlay.includes("MASTER-MARKER-S6-V2"), "Master 继承对两个 workspace 都成立");
  });

  it("full restart 语义：磁盘变更在新 session_start 后实际生效", async () => {
    // 模拟另一进程直接改动 ws-A 记忆（外部编辑将被吸收为新 revision）。
    const memoryPath = path.join(STORAGE_ROOT, "workspaces", wsAId, "MEMORY.md");
    fs.appendFileSync(memoryPath, "- OFFLINE-EDIT-MARKER\n");
    const fresh = makeFakeCtx({ cwd: WS_A, mode: "tui" });
    await pi.emitSessionStart(fresh.ctx, "startup");
    const overlay = overlayOf(await pi.emitBeforeAgentStart(fresh.ctx, "hello again"));
    assert.ok(overlay.includes("OFFLINE-EDIT-MARKER"), "重启后磁盘内容必须生效");
  });

  it("session_shutdown：footer 清理、runtime 失效、有限时间返回", async () => {
    const tui = makeFakeCtx({ cwd: WS_A, mode: "tui" });
    await pi.emitSessionStart(tui.ctx, "resume");
    const started = Date.now();
    await pi.emitSessionShutdown(tui.ctx, "quit");
    assert.ok(Date.now() - started < 2_500, "shutdown 必须有限时返回");
    const cleared = tui.record.statusUpdates.at(-1);
    assert.ok(cleared && cleared.text === undefined, "shutdown 必须清理 footer 状态");
    await assert.rejects(
      pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "status" }, tui.ctx),
      /unavailable/,
      "shutdown 后工具必须报 unavailable（直至下一次 session_start）",
    );
    // 恢复 runtime 供后续（无）测试；也验证 /reload 语义的重建路径。
    await pi.emitSessionStart(tui.ctx, "reload");
    const statusText = await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "status" }, tui.ctx);
    assert.equal((JSON.parse(statusText) as { workspaceId: string }).workspaceId, wsAId);
  });
});
