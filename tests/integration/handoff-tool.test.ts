/**
 * `workspace_memory` 协作动作与协作命令注册面（03 Phase 7 工作项 1／3；
 * AC-18 十五动作工具面的注册断言＋§6.8 envelope 可见性）：
 * - 全量 15 动作在参数 schema；
 * - agents：仅公开投影字段（无 canonicalPath／私有 memory）；
 * - handoff：工具面创建落 pending＋idempotency 去重＋第三方读取拒绝＋审计；
 * - inbox：列出待处理 handoff；print 模式命令不触发 accepted（fail closed）；
 * - /memory-agents 命令输出公开 profile。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import workspaceMemoryExtension from "../../src/adapters/pi/extension.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import {
  ALL_ACTIONS,
  COLLAB_ACTIONS,
  WORKSPACE_MEMORY_TOOL_NAME,
} from "../../src/adapters/pi/workspace-memory-tool.js";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { readRecentAuditEvents } from "../../src/storage/registry/atomic-file.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { FakePi, makeFakeCtx } from "./fake-pi-harness.js";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-handoff-tool-"));
const AGENT_HOME = path.join(ROOT, "agent-home");
const STORAGE = path.join(AGENT_HOME, "workspace-memory");
const WS_A_DIR = path.join(ROOT, "projects", "agent-alpha");
const WS_B_DIR = path.join(ROOT, "projects", "agent-beta");
const WS_C_DIR = path.join(ROOT, "projects", "agent-gamma");

describe("workspace_memory 协作动作（Phase 7）", () => {
  let pi: FakePi;
  let idA = "";
  let idB = "";

  before(async () => {
    for (const dir of [WS_A_DIR, WS_B_DIR, WS_C_DIR]) fs.mkdirSync(dir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = AGENT_HOME;
    const registry = new RegistryStore(STORAGE);
    idA = resolveWorkspaceOrThrow(registry, WS_A_DIR).workspaceId;
    idB = resolveWorkspaceOrThrow(registry, WS_B_DIR).workspaceId;
    registry.resolveAndRegister(WS_C_DIR);
    pi = new FakePi();
    workspaceMemoryExtension(pi.api);
  });

  after(() => {
    delete process.env.PI_CODING_AGENT_DIR;
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it("注册面：全量 15 动作（12 非协作＋agents/handoff/inbox）在 schema", () => {
    assert.equal(ALL_ACTIONS.length, 15);
    assert.deepEqual([...COLLAB_ACTIONS], ["agents", "handoff", "inbox"]);
    const tool = pi.tools.get(WORKSPACE_MEMORY_TOOL_NAME);
    assert.ok(tool);
    const schemaText = JSON.stringify(tool.parameters);
    for (const action of ALL_ACTIONS) {
      assert.ok(schemaText.includes(`"${action}"`), `动作 ${action} 必须在 schema`);
    }
  });

  it("agents：只暴露公开投影字段，绝无 canonicalPath／私有 memory", async () => {
    const { ctx } = makeFakeCtx({ cwd: WS_A_DIR, mode: "tui" });
    await pi.emitSessionStart(ctx, "startup");
    const text = await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "agents" }, ctx);
    const envelope = JSON.parse(text) as {
      outcome: string;
      data: { agents: Array<Record<string, unknown>> };
    };
    assert.equal(envelope.outcome, "listed");
    assert.equal(envelope.data.agents.length, 3);
    for (const agent of envelope.data.agents) {
      assert.deepEqual(
        Object.keys(agent).sort(),
        ["agentName", "createdAt", "displayName", "lastSeenAt", "publicRole", "state", "workspaceId"],
        "公开 profile 字段必须与 FR-12 一一对应",
      );
    }
    assert.ok(!text.includes(WS_B_DIR), "canonicalPath 不得出现在公开投影");
  });

  it("handoff：工具面创建落 pending（需用户确认）＋去重", async () => {
    const { ctx } = makeFakeCtx({ cwd: WS_A_DIR, mode: "tui" });
    await pi.emitSessionStart(ctx, "startup");
    const create = JSON.parse(
      await pi.callTool(
        WORKSPACE_MEMORY_TOOL_NAME,
        {
          action: "handoff",
          to: "agent-beta",
          task: "review beta project layout",
          successCriteria: ["layout reviewed"],
        },
        ctx,
      ),
    ) as { outcome: string; needsConfirmation: boolean; data: { handoffId: string; status: string } };
    assert.equal(create.outcome, "handoff-pending");
    assert.equal(create.needsConfirmation, true);
    assert.equal(create.data.status, "pending");
    const store = new HandoffStore(STORAGE);
    const stored = store.read(create.data.handoffId);
    assert.equal(stored.fromWorkspaceId, idA);
    assert.equal(stored.toWorkspaceId, idB);
    assert.equal(stored.depth, 0);
    assert.equal(stored.parentId, null);

    // idempotency：同任务再次创建命中去重窗口。
    const again = JSON.parse(
      await pi.callTool(
        WORKSPACE_MEMORY_TOOL_NAME,
        {
          action: "handoff",
          to: "agent-beta",
          task: "review   beta project\nlayout",
          successCriteria: ["layout reviewed"],
        },
        ctx,
      ),
    ) as { outcome: string; data: { handoffId: string } };
    assert.equal(again.outcome, "deduplicated");
    assert.equal(again.data.handoffId, create.data.handoffId);
  });

  it("handoff envelope 可见性：第三方 workspace 读取拒绝＋审计（§6.8）", async () => {
    const { ctx: ctxA } = makeFakeCtx({ cwd: WS_A_DIR, mode: "tui" });
    await pi.emitSessionStart(ctxA, "startup");
    const created = JSON.parse(
      await pi.callTool(
        WORKSPACE_MEMORY_TOOL_NAME,
        {
          action: "handoff",
          to: "agent-beta",
          task: "visibility probe task",
          successCriteria: ["probe"],
        },
        ctxA,
      ),
    ) as { data: { handoffId: string } };
    const handoffId = created.data.handoffId;

    // from（A）可读。
    const readBack = JSON.parse(
      await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "handoff", handoffId }, ctxA),
    ) as { outcome: string };
    assert.equal(readBack.outcome, "read");

    // 第三方（C）拒绝＋审计。
    const { ctx: ctxC } = makeFakeCtx({ cwd: WS_C_DIR, mode: "tui" });
    await pi.emitSessionStart(ctxC, "new");
    await assert.rejects(
      () => pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "handoff", handoffId }, ctxC),
      (error: Error) => error.message.includes("denied"),
    );
    const audits = readRecentAuditEvents(registryLayout(STORAGE).auditDir, {
      event: "handoff-envelope-denied",
    });
    assert.ok(audits.length >= 1, "第三方读取必须写审计");
  });

  it("inbox：列出待处理 handoff（工具面只读，接受仅命令面确认）", async () => {
    const { ctx } = makeFakeCtx({ cwd: WS_A_DIR, mode: "tui" });
    await pi.emitSessionStart(ctx, "new");
    const inbox = JSON.parse(
      await pi.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "inbox" }, ctx),
    ) as {
      outcome: string;
      needsConfirmation: boolean;
      data: { handoffs: Array<{ status: string }>; note: string };
    };
    assert.equal(inbox.outcome, "listed");
    assert.equal(inbox.needsConfirmation, true);
    assert.ok(inbox.data.handoffs.length >= 1);
    assert.ok(inbox.data.handoffs.every((h) => h.status === "pending"));
  });

  it("print 模式 /memory-inbox：不触发 accepted（fail closed），/memory-agents 输出公开 profile", async () => {
    const { ctx } = makeFakeCtx({ cwd: WS_A_DIR, mode: "print" });
    await pi.emitSessionStart(ctx, "new");
    const before = new HandoffStore(STORAGE).list({ status: "pending" }).length;
    await pi.runCommand("memory-inbox", "", ctx);
    const after = new HandoffStore(STORAGE).list({ status: "pending" }).length;
    assert.equal(after, before, "print 模式绝不把 pending 推进到 accepted");
    const pendingStill = new HandoffStore(STORAGE).list();
    assert.ok(pendingStill.every((h) => h.status === "pending"));

    pi.sentMessages.length = 0;
    await pi.runCommand("memory-agents", "", ctx);
    const output = pi.sentMessages.map((m) => m.content).join("\n");
    assert.ok(output.includes("agent-alpha") && output.includes("agent-beta"));
    assert.ok(!output.includes(WS_B_DIR), "命令输出不得泄露 canonicalPath");
  });
});
