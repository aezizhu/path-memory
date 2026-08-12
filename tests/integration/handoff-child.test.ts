/**
 * Handoff 目标侧子进程边界（AC-08／AC-22；02-架构方案 §10.3 第 1 层，
 * 03 Phase 7 Exit Gate"子进程读取其他 workspace 私有记忆文件失败并留审计"）：
 * 经 fake-pi-harness 驱动真实扩展注册面：
 * - 子进程会话：任务包注入 before_agent_start；
 * - tool_call 拦截：读 A 私有 memory 拒绝＋审计；master／自身 workspace 允许；
 *   写中央存储拒绝；bash 引用敏感路径拒绝；
 * - workspace 失配：exit 86＋stderr 标记＋审计（B 不执行任务）；
 * - 非 handoff 会话不受拦截影响。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import workspaceMemoryExtension from "../../src/adapters/pi/extension.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import { readRecentAuditEvents } from "../../src/storage/registry/atomic-file.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
  WORKSPACE_MISMATCH_EXIT_CODE,
} from "../../src/collaboration/handoff-protocol.js";
import {
  detectHandoffChild,
  enforceChildWorkspaceBinding,
} from "../../src/adapters/pi/handoff-child.js";
import { WorkspaceMemoryRuntime } from "../../src/adapters/pi/runtime.js";
import { FakePi, makeFakeCtx } from "./fake-pi-harness.js";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-handoff-child-"));
const AGENT_HOME = path.join(ROOT, "agent-home");
const STORAGE = path.join(AGENT_HOME, "workspace-memory");
const WS_A_DIR = path.join(ROOT, "projects", "ws-A");
const WS_B_DIR = path.join(ROOT, "projects", "ws-B");

const HANDOFF_ENV_KEYS = [ENV_HANDOFF_ID, ENV_HANDOFF_FILE, ENV_HANDOFF_DEPTH, ENV_EXPECTED_WORKSPACE];

function clearHandoffEnv(): void {
  for (const key of HANDOFF_ENV_KEYS) delete process.env[key];
}

async function dispatchToolCall(
  pi: FakePi,
  ctx: ExtensionContext,
  event: Omit<ToolCallEvent, "type">,
): Promise<{ block?: boolean; reason?: string } | undefined> {
  const handlers = pi.handlers.get("tool_call") ?? [];
  for (const handler of handlers) {
    const result = (await handler({ type: "tool_call", ...event }, ctx)) as
      | { block?: boolean; reason?: string }
      | undefined;
    if (result?.block) return result;
  }
  return undefined;
}

describe("handoff 子进程边界（AC-22）", () => {
  let idA = "";
  let idB = "";
  let pi: FakePi;
  let taskFile = "";

  before(async () => {
    fs.mkdirSync(WS_A_DIR, { recursive: true });
    fs.mkdirSync(WS_B_DIR, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = AGENT_HOME;
    clearHandoffEnv();
    // 注册 A／B（真实 Registry），并给 A 写一份私有 memory。
    const registry = new RegistryStore(STORAGE);
    idA = resolveWorkspaceOrThrow(registry, WS_A_DIR).workspaceId;
    idB = resolveWorkspaceOrThrow(registry, WS_B_DIR).workspaceId;
    fs.mkdirSync(path.join(STORAGE, "workspaces", idA), { recursive: true });
    fs.writeFileSync(path.join(STORAGE, "workspaces", idA, "MEMORY.md"), "# A PRIVATE SECRET\n");
    fs.mkdirSync(path.join(STORAGE, "master"), { recursive: true });
    fs.writeFileSync(path.join(STORAGE, "master", "USER.md"), "# shared master\n");
    fs.mkdirSync(path.join(STORAGE, "workspaces", idB), { recursive: true });
    fs.writeFileSync(path.join(STORAGE, "workspaces", idB, "MEMORY.md"), "# B own memory\n");
    // 任务文件（0600）。
    taskFile = path.join(ROOT, "task.prompt");
    fs.writeFileSync(taskFile, "# Handoff 任务包\n\nCHILD-TASK-MARKER audit B\n", { mode: 0o600 });

    pi = new FakePi();
    workspaceMemoryExtension(pi.api);
  });

  after(() => {
    clearHandoffEnv();
    delete process.env.PI_CODING_AGENT_DIR;
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it("子进程会话：workspace 校验通过＋任务包注入 before_agent_start", async () => {
    process.env[ENV_HANDOFF_ID] = "h-child-1";
    process.env[ENV_HANDOFF_FILE] = taskFile;
    process.env[ENV_HANDOFF_DEPTH] = "0";
    process.env[ENV_EXPECTED_WORKSPACE] = idB;
    const { ctx } = makeFakeCtx({ cwd: WS_B_DIR, mode: "json" });
    await pi.emitSessionStart(ctx, "startup");
    const prompt = await pi.emitBeforeAgentStart(ctx, "开始执行");
    assert.ok(prompt.includes("# Handoff Task Context"), "任务段必须注入");
    assert.ok(prompt.includes("CHILD-TASK-MARKER"), "任务正文来自 0600 任务文件");
  });

  it("tool_call：读取 A 私有 memory 被拒绝并写审计（AC-22）", async () => {
    const { ctx } = makeFakeCtx({ cwd: WS_B_DIR, mode: "json" });
    const result = await dispatchToolCall(pi, ctx, {
      toolCallId: "t1",
      toolName: "read",
      input: { path: path.join(STORAGE, "workspaces", idA, "MEMORY.md") },
    } as never);
    assert.ok(result?.block, "必须 block");
    const audits = readRecentAuditEvents(registryLayout(STORAGE).auditDir, {
      event: "handoff-path-denied",
    });
    assert.ok(audits.length >= 1, "越权读取必须写审计");
    assert.equal(audits[0]!.toolName, "read");
  });

  it("tool_call：master 与目标自身 workspace 允许读取", async () => {
    const { ctx } = makeFakeCtx({ cwd: WS_B_DIR, mode: "json" });
    const master = await dispatchToolCall(pi, ctx, {
      toolCallId: "t2",
      toolName: "read",
      input: { path: path.join(STORAGE, "master", "USER.md") },
    } as never);
    assert.equal(master, undefined, "master 可读");
    const own = await dispatchToolCall(pi, ctx, {
      toolCallId: "t3",
      toolName: "read",
      input: { path: path.join(STORAGE, "workspaces", idB, "MEMORY.md") },
    } as never);
    assert.equal(own, undefined, "目标自身 workspace 可读");
    const project = await dispatchToolCall(pi, ctx, {
      toolCallId: "t4",
      toolName: "grep",
      input: { pattern: "x", path: WS_B_DIR },
    } as never);
    assert.equal(project, undefined, "目标项目内可读");
  });

  it("tool_call：写中央存储／agent-home 与敏感 bash 均被拒绝", async () => {
    const { ctx } = makeFakeCtx({ cwd: WS_B_DIR, mode: "json" });
    const write = await dispatchToolCall(pi, ctx, {
      toolCallId: "t5",
      toolName: "write",
      input: { path: path.join(STORAGE, "master", "MEMORY.md"), content: "x" },
    } as never);
    assert.ok(write?.block, "写 master 必须拒绝（Master 始终不可写）");
    const bash = await dispatchToolCall(pi, ctx, {
      toolCallId: "t6",
      toolName: "bash",
      input: { command: `cat ${path.join(STORAGE, "workspaces", idA, "MEMORY.md")}` },
    } as never);
    assert.ok(bash?.block, "bash 引用敏感路径必须拒绝");
  });

  it("非 handoff 会话：拦截不生效（普通读取放行）", async () => {
    clearHandoffEnv();
    const { ctx } = makeFakeCtx({ cwd: WS_B_DIR, mode: "tui" });
    await pi.emitSessionStart(ctx, "new");
    const result = await dispatchToolCall(pi, ctx, {
      toolCallId: "t7",
      toolName: "read",
      input: { path: path.join(STORAGE, "workspaces", idA, "MEMORY.md") },
    } as never);
    assert.equal(result, undefined, "非 handoff 会话不受子进程边界约束");
    // 恢复子进程 env 供后续用例。
    process.env[ENV_HANDOFF_ID] = "h-child-1";
    process.env[ENV_HANDOFF_FILE] = taskFile;
    process.env[ENV_HANDOFF_DEPTH] = "0";
    process.env[ENV_EXPECTED_WORKSPACE] = idB;
    const { ctx: ctxB } = makeFakeCtx({ cwd: WS_B_DIR, mode: "json" });
    await pi.emitSessionStart(ctxB, "new");
  });

  it("workspace 失配：exit 86＋stderr 标记＋审计，不执行任务（工作项 11）", () => {
    process.env[ENV_EXPECTED_WORKSPACE] = idA; // 期望 A 但 cwd 解析为 B
    const child = detectHandoffChild(process.env);
    assert.ok(child);
    const { ctx } = makeFakeCtx({ cwd: WS_B_DIR, mode: "json" });
    void ctx;
    const runtime = WorkspaceMemoryRuntime.create({
      storageRoot: STORAGE,
      cwd: WS_B_DIR,
      host: {
        cwd: WS_B_DIR,
        hasUI: false,
        mode: "handoff-child",
        isProjectTrusted: () => true,
        sessionId: null,
        getEnv: (n: string) => process.env[n],
      },
      confirmation: { confirm: async () => ({ outcome: "denied", reason: "non-interactive" }) },
    });
    let exitCode: number | null = null;
    const passed = enforceChildWorkspaceBinding(runtime, child!, (code) => {
      exitCode = code;
    });
    assert.equal(passed, false);
    assert.equal(exitCode, WORKSPACE_MISMATCH_EXIT_CODE);
    const audits = readRecentAuditEvents(registryLayout(STORAGE).auditDir, {
      event: "handoff-workspace-mismatch",
    });
    assert.ok(audits.length >= 1);
    process.env[ENV_EXPECTED_WORKSPACE] = idB;
  });
});
