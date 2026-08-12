/**
 * CC handoff 用户视角 E2E（CC-4 Exit Gate；对位 handoff-e2e.test.ts 的
 * Pi 管线）：真实子进程（node fixture 模拟 claude -p --output-format
 * stream-json 行为）走完整 CC 管线：
 *
 * 工具面创建（pending）→ accept 动作＋gate token 握手（CcConfirmation
 * 原子消费 PreToolUse 签发的单次 token）→ broker spawn（目标 cwd＋
 * PI_WSM_* 线协议 env＋0600 任务文件＋0600 子设置文件）→ stream-json
 * 回传（tool_use id→name 表还原 tool-result）→ completed → 来源 daily
 * 摘要。另覆盖：
 * - mismatch stderr 标记 → failed(workspace-mismatch)（CC 子进程无退出码
 *   86 通道，broker 认 stderr 标记）；
 * - 取消：SIGTERM 被忽略 → SIGKILL fallback → cancelled(user-abort)。
 *
 * 沙箱铁律：PATH_MEMORY_ROOT=<tmp>；不触真实 ~/.pi、~/.claude。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  CC_CHILD_SETTINGS_FILENAME,
  CcAgentExecutor,
} from "../../src/collaboration/cc-agent-executor.js";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { HandoffBroker } from "../../src/collaboration/broker.js";
import { DEFAULT_COLLABORATION_CONFIG } from "../../src/collaboration/collab-config.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import { nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { buildCollab } from "../../src/adapters/shared/collab-wiring.js";
import { withSharedFileMutationQueue } from "../../src/adapters/shared/file-mutation-queue.js";
import { executeAction } from "../../src/adapters/shared/memory-actions.js";
import type { ActionDeps, MemoryActionParams } from "../../src/adapters/shared/memory-actions.js";
import { buildCcRuntime } from "../../src/adapters/claude-code/cc-runtime.js";
import { issueGateToken } from "../../src/adapters/claude-code/gate-token.js";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
} from "../../src/collaboration/handoff-protocol.js";
import { makeEnvelope } from "../unit/handoff-fixtures.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "cc-fake-claude-child.ts");
// 子进程 cwd 是沙箱临时目录：tsx 必须用绝对路径注入，不能靠 cwd 解析。
const TSX = createRequire(import.meta.url).resolve("tsx");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-cc-handoff-e2e-"));
const STORAGE = path.join(ROOT, "storage");
const WS_A_DIR = path.join(ROOT, "projects", "alpha");
const WS_B_DIR = path.join(ROOT, "projects", "beta");
const SESSION = "cc4-e2e-session";

/** CC 宿主视角的环境（PATH_MEMORY_ROOT 沙箱；父进程非 handoff child）。 */
function parentEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_CODING_AGENT_DIR;
  delete env[ENV_HANDOFF_ID];
  delete env[ENV_HANDOFF_FILE];
  delete env[ENV_HANDOFF_DEPTH];
  delete env[ENV_EXPECTED_WORKSPACE];
  env.PATH_MEMORY_ROOT = STORAGE;
  env.CLAUDE_CODE_ENTRYPOINT = "cli";
  return env;
}

/** 真实 CC 执行器：node fixture 模拟 claude stream-json 模式。 */
function fixtureExecutor(killGraceMs = 700): CcAgentExecutor {
  return new CcAgentExecutor({
    storageRoot: STORAGE,
    command: process.execPath,
    buildArgs: () => ["--import", TSX, FIXTURE],
    killGraceMs,
  });
}

/** MCP server 的 ActionDeps 同构装配（executor 换 fixture 命令）。 */
function actionDeps(
  runtime: ReturnType<typeof buildCcRuntime>["runtime"],
  env: NodeJS.ProcessEnv,
): ActionDeps {
  return {
    getRuntime: () => runtime,
    queue: withSharedFileMutationQueue,
    buildCollabHandles: (rt) => buildCollab(rt, fixtureExecutor()),
    hostInfo: { hostName: "Claude Code", hostVersion: "e2e" },
    env,
  };
}

describe("CC handoff E2E（真实子进程管线）", () => {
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
  });

  after(() => {
    delete process.env.PI_WSM_TEST_BEHAVIOR;
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it("A→B 全流程：创建→gate token accept→真实子进程→completed→daily 摘要", async () => {
    process.env.PI_WSM_TEST_BEHAVIOR = "success";
    const env = parentEnv();

    // 1) 工具面创建（模拟模型经 MCP 发起）→ pending。
    const createBuild = buildCcRuntime({
      cwd: WS_A_DIR,
      sessionId: null,
      permissionMode: null,
      access: "full",
      env,
    });
    const created = await executeAction(
      {
        action: "handoff",
        to: "beta",
        task: "audit the beta project and report",
        context: "A only shares this minimal context line",
        successCriteria: ["beta audited", "report produced"],
      } as MemoryActionParams,
      actionDeps(createBuild.runtime, env),
    );
    assert.equal(created.outcome, "handoff-pending");
    const handoffId = (created.data as { handoffId: string }).handoffId;

    // 2) accept：PreToolUse 已签发的单次 gate token 是唯一批准凭据
    //    （CcConfirmation 重算入参 hash 原子消费——生产 MCP 同路径）。
    const acceptArgs = { action: "accept", handoffId };
    issueGateToken(STORAGE, SESSION, acceptArgs, "accept");
    const acceptBuild = buildCcRuntime({
      cwd: WS_A_DIR,
      sessionId: null,
      permissionMode: null,
      access: "full",
      gateToolInput: acceptArgs,
      env,
    });
    const accepted = await executeAction(
      acceptArgs as MemoryActionParams,
      actionDeps(acceptBuild.runtime, env),
    );
    assert.equal(accepted.outcome, "completed", JSON.stringify(accepted));

    // 3) 终态断言：completed＋result 绑定 success criteria＋证据＋权威 usage。
    const store = new HandoffStore(STORAGE);
    const final = store.read(handoffId);
    assert.equal(final.status, "completed", `statusReason=${final.statusReason}`);
    assert.equal(final.result?.summary, "task done by fake claude child");
    assert.equal(final.result?.verdicts.length, 2);
    assert.ok(final.result!.verdicts.every((v) => v.met && v.evidence.length > 0));
    assert.equal(final.result?.exitCode, 0);
    assert.equal(final.result?.usage?.outputTokens, 200, "result 行的权威 usage 胜出");

    // 4) 目标侧私有诊断附件；stderr 证明子进程 cwd＝目标 workspace root、
    //    线协议 env 送达；events.ndjson 证明 tool_use id→name 表生效。
    const artifacts = store.artifactsDir(idB, handoffId);
    const stderrLog = fs.readFileSync(path.join(artifacts, "stderr.log"), "utf-8");
    assert.ok(stderrLog.includes(`cwd=${fs.realpathSync(WS_B_DIR)}`));
    assert.ok(stderrLog.includes(`handoff=${handoffId}`));
    const eventsLog = fs.readFileSync(path.join(artifacts, "events.ndjson"), "utf-8");
    assert.ok(
      eventsLog.includes('{"type":"tool-result","toolName":"Read","isError":false}'),
      "tool_result 经 id→name 表还原为 Read",
    );

    // 5) 0600 任务文件（terminal 后移入附件；mode 保留）＋最小任务包。
    const taskPrompt = path.join(artifacts, "task.prompt");
    assert.ok(fs.existsSync(taskPrompt), "任务文件随 terminal 移入附件");
    assert.equal(fs.statSync(taskPrompt).mode & 0o777, 0o600, "任务文件 0600");
    const packet = fs.readFileSync(taskPrompt, "utf-8");
    assert.ok(packet.includes("audit the beta project"));
    assert.ok(packet.includes("A only shares this minimal context line"));
    assert.ok(!packet.includes("A-PRIVATE-FACT"), "A 私有 memory 绝不进任务包（AC-08）");

    // 6) 0600 子设置文件：hooks＋mcpServers 绝对路径接线本插件产物。
    const settingsFile = path.join(artifacts, CC_CHILD_SETTINGS_FILENAME);
    assert.ok(fs.existsSync(settingsFile), "子设置文件落 artifacts 目录");
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600, "子设置文件 0600");
    const settings = JSON.parse(fs.readFileSync(settingsFile, "utf-8")) as {
      hooks: Record<string, unknown>;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "SessionEnd"]) {
      assert.ok(settings.hooks[event], `child settings wires ${event}`);
    }
    const mcp = settings.mcpServers["workspace-memory"];
    assert.ok(mcp, "child settings wires workspace-memory MCP");
    assert.ok(path.isAbsolute(mcp.args[0]!), "MCP server path is absolute");

    // 7) 结果摘要写入来源（A）daily，标注"模型生成、未验证"（§6.8）。
    const today = nowSingaporeIso().slice(0, 10);
    const daily = fs.readFileSync(
      path.join(STORAGE, "workspaces", idA, "daily", `${today}.md`),
      "utf-8",
    );
    assert.ok(daily.includes(`handoff ${handoffId} completed`));
    assert.ok(daily.includes("模型生成、未验证"));
  });

  it("accept 无 gate token → denied，envelope 保持 pending（fail closed）", async () => {
    process.env.PI_WSM_TEST_BEHAVIOR = "success";
    const env = parentEnv();
    const store = new HandoffStore(STORAGE);
    const envelope = makeEnvelope({
      fromWorkspaceId: idA,
      toWorkspaceId: idB,
      task: "task that must not run without a token",
    });
    store.create(envelope);
    const build = buildCcRuntime({
      cwd: WS_A_DIR,
      sessionId: null,
      permissionMode: null,
      access: "full",
      gateToolInput: { action: "accept", handoffId: envelope.handoffId },
      env,
    });
    await assert.rejects(
      executeAction(
        { action: "accept", handoffId: envelope.handoffId } as MemoryActionParams,
        actionDeps(build.runtime, env),
      ),
      /handoff 未执行/,
    );
    assert.equal(store.read(envelope.handoffId).status, "pending", "no token → stays pending");
  });

  it("mismatch stderr 标记 → failed(workspace-mismatch)", async () => {
    process.env.PI_WSM_TEST_BEHAVIOR = "mismatch";
    const store = new HandoffStore(STORAGE);
    const registry = new RegistryStore(STORAGE);
    const envelope = makeEnvelope({
      fromWorkspaceId: idA,
      toWorkspaceId: idB,
      task: "task that will hit the binding mismatch",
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
    assert.equal(final.statusReason, "workspace-mismatch");
    const stderrLog = fs.readFileSync(
      path.join(store.artifactsDir(idB, envelope.handoffId), "stderr.log"),
      "utf-8",
    );
    assert.ok(stderrLog.includes("PI_WSM_WORKSPACE_MISMATCH"), "stderr 标记是判定载体");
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
      executor: fixtureExecutor(700),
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
});
