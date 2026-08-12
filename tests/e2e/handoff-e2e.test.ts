/**
 * Handoff 用户视角 E2E（03 Phase 7 Exit Gate；§9.5 第 7/13 条对应面）：
 * 真实子进程（node fixture 模拟 pi --mode json 行为）走完整管线：
 * 工具创建（pending）→ /memory-inbox 用户确认（accepted）→ broker spawn
 * （目标 cwd＋环境变量＋0600 任务文件）→ NDJSON 回传 → completed；
 * 结果摘要落来源 daily（标注模型生成、未验证）；B 只收到最小任务包；
 * 取消路径：SIGTERM 被忽略 → SIGKILL fallback → cancelled(user-abort)。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { registerWorkspaceMemoryTool, WORKSPACE_MEMORY_TOOL_NAME } from "../../src/adapters/pi/workspace-memory-tool.js";
import { registerMemoryCommands } from "../../src/adapters/pi/commands.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import { WorkspaceMemoryRuntime } from "../../src/adapters/pi/runtime.js";
import { PiAgentExecutor } from "../../src/collaboration/pi-agent-executor.js";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { HandoffBroker } from "../../src/collaboration/broker.js";
import { DEFAULT_COLLABORATION_CONFIG } from "../../src/collaboration/collab-config.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { makeEnvelope } from "../unit/handoff-fixtures.js";
import type { HostContextPort, ConfirmationPort } from "../../src/core/ports/index.js";
import type { HostMode } from "../../src/core/ports/index.js";
import { FakePi, makeFakeCtx } from "../integration/fake-pi-harness.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "handoff-fake-pi-child.ts");
// 子进程 cwd 是沙箱临时目录：tsx 必须用绝对路径注入，不能靠 cwd 解析。
const TSX = createRequire(import.meta.url).resolve("tsx");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-handoff-e2e-"));
const STORAGE = path.join(ROOT, "agent-home", "workspace-memory");
const WS_A_DIR = path.join(ROOT, "projects", "alpha");
const WS_B_DIR = path.join(ROOT, "projects", "beta");

function fakeHost(cwd: string, mode: HostMode, hasUI: boolean): HostContextPort {
  return {
    cwd,
    hasUI,
    mode,
    isProjectTrusted: () => true,
    sessionId: null,
    getEnv: (name: string) => process.env[name],
  };
}

/** E2E 中"用户"对确认一律点头（accept-handoff 等）。 */
const approvingUser: ConfirmationPort = {
  confirm: async () => ({ outcome: "approved" }),
};

/** 真实子进程执行器：node fixture 模拟 pi json 模式。 */
function fixtureExecutor(): PiAgentExecutor {
  return new PiAgentExecutor({
    command: process.execPath,
    buildArgs: () => ["--import", TSX, FIXTURE],
    killGraceMs: 700,
  });
}

describe("handoff E2E（真实子进程管线）", () => {
  let pi: FakePi;
  let runtime: WorkspaceMemoryRuntime | null = null;
  let idA = "";
  let idB = "";

  before(() => {
    fs.mkdirSync(WS_A_DIR, { recursive: true });
    fs.mkdirSync(WS_B_DIR, { recursive: true });
    const registry = new RegistryStore(STORAGE);
    idA = resolveWorkspaceOrThrow(registry, WS_A_DIR).workspaceId;
    idB = resolveWorkspaceOrThrow(registry, WS_B_DIR).workspaceId;
    // A 的私有 memory（不得进入 B 的任务包）。
    fs.mkdirSync(path.join(STORAGE, "workspaces", idA), { recursive: true });
    fs.writeFileSync(
      path.join(STORAGE, "workspaces", idA, "MEMORY.md"),
      "# A-PRIVATE-FACT never share\n",
    );
    pi = new FakePi();
    const wiring = {
      getRuntime: () => runtime,
      confirmationPort: approvingUser,
      executor: fixtureExecutor(),
    };
    registerWorkspaceMemoryTool(pi.api, wiring);
    registerMemoryCommands(pi.api, wiring);
  });

  after(() => {
    delete process.env.PI_WSM_TEST_BEHAVIOR;
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  function startSession(cwd: string, mode: HostMode = "tui"): void {
    runtime = WorkspaceMemoryRuntime.create({
      storageRoot: STORAGE,
      cwd,
      host: fakeHost(cwd, mode, mode === "tui"),
      confirmation: approvingUser,
    });
  }

  it("A→B 全流程：创建→用户确认→真实子进程→completed→daily 摘要", async () => {
    process.env.PI_WSM_TEST_BEHAVIOR = "success";
    startSession(WS_A_DIR, "tui");
    const { ctx } = makeFakeCtx({ cwd: WS_A_DIR, mode: "tui" });

    // 1) 工具面创建（模拟模型发起）→ pending。
    const created = JSON.parse(
      await pi.callTool(
        WORKSPACE_MEMORY_TOOL_NAME,
        {
          action: "handoff",
          to: "beta",
          task: "audit the beta project and report",
          context: "A only shares this minimal context line",
          successCriteria: ["beta audited", "report produced"],
        },
        ctx,
      ),
    ) as { data: { handoffId: string; status: string } };
    assert.equal(created.data.status, "pending");
    const handoffId = created.data.handoffId;

    // 2) 用户经 /memory-inbox 确认并执行（真实子进程）。
    await pi.runCommand("memory-inbox", handoffId, ctx);

    // 3) 终态断言：completed＋result 绑定 success criteria＋证据。
    const store = new HandoffStore(STORAGE);
    const final = store.read(handoffId);
    assert.equal(final.status, "completed", `statusReason=${final.statusReason}`);
    assert.equal(final.result?.summary, "task done by fake child");
    assert.equal(final.result?.verdicts.length, 2);
    assert.ok(final.result!.verdicts.every((v) => v.met && v.evidence.length > 0));
    assert.equal(final.result?.exitCode, 0);
    assert.equal(final.result?.usage?.outputTokens, 200);

    // 4) 目标侧私有诊断附件；stderr 证明子进程 cwd＝目标 workspace root。
    const artifacts = store.artifactsDir(idB, handoffId);
    const stderrLog = fs.readFileSync(path.join(artifacts, "stderr.log"), "utf-8");
    assert.ok(stderrLog.includes(`cwd=${fs.realpathSync(WS_B_DIR)}`));
    assert.ok(fs.existsSync(path.join(artifacts, "events.ndjson")));
    assert.ok(fs.existsSync(path.join(artifacts, "task.prompt")), "任务文件随 terminal 移入附件");

    // 5) B 只收到最小任务包：任务包不含 A 的私有 memory。
    const packet = fs.readFileSync(path.join(artifacts, "task.prompt"), "utf-8");
    assert.ok(packet.includes("audit the beta project"));
    assert.ok(packet.includes("A only shares this minimal context line"));
    assert.ok(!packet.includes("A-PRIVATE-FACT"), "A 私有 memory 绝不进任务包（AC-08）");

    // 6) 结果摘要写入来源（A）daily，标注"模型生成、未验证"（§6.8）。
    const today = nowSingaporeIso().slice(0, 10);
    const daily = fs.readFileSync(
      path.join(STORAGE, "workspaces", idA, "daily", `${today}.md`),
      "utf-8",
    );
    assert.ok(daily.includes(`handoff ${handoffId} completed`));
    assert.ok(daily.includes("模型生成、未验证"));
  });

  it("取消：SIGTERM 被忽略 → SIGKILL fallback → cancelled(user-abort)", async () => {
    process.env.PI_WSM_TEST_BEHAVIOR = "hang-ignore-sigterm";
    const store = new HandoffStore(STORAGE);
    const registry = new RegistryStore(STORAGE);
    const envelope = makeEnvelope({
      fromWorkspaceId: idA,
      toWorkspaceId: idB,
      task: "long running cancellable task",
      timeoutMs: 60_000,
    });
    store.create(envelope);
    store.transition(envelope.handoffId, "accepted");
    const broker = new HandoffBroker({
      storageRoot: STORAGE,
      store,
      config: { ...DEFAULT_COLLABORATION_CONFIG, killGraceMs: 700 },
      executor: fixtureExecutor(),
      loadRegistry: () => registry.load(),
      resolverEnv: registry.env,
    });
    const controller = new AbortController();
    const pending = broker.execute(envelope.handoffId, { abortSignal: controller.signal });
    // 等待子进程真实启动后取消。
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    controller.abort();
    const final = await pending;
    assert.equal(final.status, "cancelled");
    assert.equal(final.statusReason, "user-abort");
    // SIGTERM 被忽略的证据在 stderr 附件（证明走了 SIGKILL fallback）。
    const stderrLog = fs.readFileSync(
      path.join(store.artifactsDir(idB, envelope.handoffId), "stderr.log"),
      "utf-8",
    );
    assert.ok(stderrLog.includes("SIGTERM ignored"), "子进程必须真实收到过 SIGTERM");
  });

  it("bad-report：真实子进程 exit 0 无回传 → failed(report-invalid)", async () => {
    process.env.PI_WSM_TEST_BEHAVIOR = "bad-report";
    const store = new HandoffStore(STORAGE);
    const registry = new RegistryStore(STORAGE);
    const envelope = makeEnvelope({
      fromWorkspaceId: idA,
      toWorkspaceId: idB,
      task: "task that will be reported badly",
      timeoutMs: 30_000,
    });
    store.create(envelope);
    store.transition(envelope.handoffId, "accepted");
    const broker = new HandoffBroker({
      storageRoot: STORAGE,
      store,
      config: DEFAULT_COLLABORATION_CONFIG,
      executor: fixtureExecutor(),
      loadRegistry: () => registry.load(),
      resolverEnv: registry.env,
    });
    const final = await broker.execute(envelope.handoffId);
    assert.equal(final.status, "failed");
    assert.equal(final.statusReason, "report-invalid");
    assert.ok(
      fs.existsSync(path.join(store.artifactsDir(idB, envelope.handoffId), "report-diff.json")),
    );
  });
});
