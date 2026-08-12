/**
 * 共享 store E2E（CC-5 Exit Gate；CC adapter 计划 §共享中央存储）。
 *
 * 头号不变量：**同一个目录，无论从 Pi 还是 CC 进入，都是同一个 Agent、
 * 同一份记忆。** 本测试用同一个 tmp 中央存储：
 * 1. Pi fake-harness（shared runtime＋fake host ports＝Pi 工具面同源
 *    executeAction 路径）initialize＋写工作区记忆；
 * 2. 真实 CC MCP server（dist 产物、stdio JSON-RPC）在同一 cwd 下
 *    status/read/doctor——workspace UUID、Agent 名称、记忆内容逐一相同；
 * 3. 双宿主 doctor 报告同 UUID＋同 storage root＋各自决策分支；
 * 4. A/B 隔离对 buildCcRuntime 复跑：同 store 两个目录＝两个 UUID，
 *    B 的注入面绝不含 A 的私有事实（AC-03 复刻到 CC runtime）。
 *
 * 沙箱铁律：PATH_MEMORY_ROOT=<tmp>；不触真实 ~/.pi、~/.claude。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WorkspaceMemoryRuntime } from "../../src/adapters/shared/runtime.js";
import { buildCollab } from "../../src/adapters/shared/collab-wiring.js";
import { buildDoctorReport } from "../../src/adapters/shared/doctor-report.js";
import { withSharedFileMutationQueue } from "../../src/adapters/shared/file-mutation-queue.js";
import { resolveSharedStorageRoot } from "../../src/adapters/shared/storage-root.js";
import {
  WORKSPACE_MEMORY_TOOL_NAME,
  executeAction,
} from "../../src/adapters/shared/memory-actions.js";
import type { ActionDeps, MemoryActionParams } from "../../src/adapters/shared/memory-actions.js";
import { buildCcRuntime } from "../../src/adapters/claude-code/cc-runtime.js";
import { saveLastUserPrompt } from "../../src/adapters/claude-code/session-state.js";
import {
  FakeAgentExecutor,
  FakeConfirmation,
  FakeHostContext,
} from "../unit/fake-host-adapter.js";
import { assertDistBuilt, makeSandbox, sandboxEnv } from "./cc-harness.js";
import type { CcSandbox } from "./cc-harness.js";
import { McpStdioClient, parseEnvelope } from "./mcp-harness.js";

const EXPLICIT_PROMPT = "记住这些内容到长期记忆";
const SHARED_MARKER = "SHARED-STORE-FACT-heron-compass-5150";
const A_PRIVATE_FACT = "A-PRIVATE-FACT-osprey-lantern-6161";

/** Pi fake-harness：shared runtime＋fake ports＝Pi 工具面同源执行路径。 */
function buildPiSide(storageRoot: string, cwd: string) {
  const host = new FakeHostContext({ cwd, mode: "tui", sessionId: "pi-shared-e2e" });
  const confirmation = new FakeConfirmation(host);
  const runtime = WorkspaceMemoryRuntime.create({ storageRoot, cwd, host, confirmation });
  const deps: ActionDeps = {
    getRuntime: () => runtime,
    queue: withSharedFileMutationQueue,
    buildCollabHandles: (rt) => buildCollab(rt, new FakeAgentExecutor()),
    hostInfo: {
      hostName: "Pi",
      hostVersion: "test",
      storageSource: resolveSharedStorageRoot({ PATH_MEMORY_ROOT: storageRoot }).source,
    },
    env: { PATH_MEMORY_ROOT: storageRoot },
  };
  return { runtime, deps };
}

async function piAct(
  side: ReturnType<typeof buildPiSide>,
  params: MemoryActionParams,
): Promise<Record<string, unknown>> {
  return (await executeAction(params, side.deps)) as unknown as Record<string, unknown>;
}

describe("shared central store: Pi writes, CC reads the same agent (headline invariant)", () => {
  let sandbox: CcSandbox;
  let client: McpStdioClient;
  let piWorkspaceId: string;
  let piAgentName: string;

  before(async () => {
    assertDistBuilt();
    sandbox = makeSandbox("shared-store");

    // ── Pi 侧：initialize ＋ 显式意图写入 ────────────────────────────
    const pi = buildPiSide(sandbox.storageRoot, sandbox.workspace);
    assert.equal(pi.runtime.available, true, pi.runtime.fatalError ?? "pi runtime available");
    pi.runtime.lastUserPrompt = EXPLICIT_PROMPT;
    await piAct(pi, { action: "initialize" } as MemoryActionParams);
    const write = await piAct(pi, {
      action: "write",
      layer: "workspace",
      file: "MEMORY.md",
      content: SHARED_MARKER,
      reason: "shared-store e2e",
    } as MemoryActionParams);
    assert.equal(write.outcome, "written");
    assert.equal(write.readBackVerified, true);
    piWorkspaceId = pi.runtime.workspaceId as string;
    piAgentName = pi.runtime.agentName();
    assert.ok(piWorkspaceId, "pi bound a workspace UUID");

    // ── CC 侧：真实 dist MCP server，同一存储、同一 cwd ─────────────
    client = new McpStdioClient(
      sandboxEnv(sandbox.storageRoot, { CLAUDE_PROJECT_DIR: sandbox.workspace }),
      sandbox.workspace,
    );
    await client.initialize();
  });

  after(async () => client.close());

  it("CC status resolves the SAME workspace UUID and agent name", async () => {
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "status" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const envelope = parseEnvelope(result);
    assert.equal(envelope.workspaceId, piWorkspaceId, "same UUID from both hosts");
    const data = envelope.data as { agentName: string; rootPath: string };
    assert.equal(data.agentName, piAgentName, "same agent name from both hosts");
    assert.equal(data.rootPath, fs.realpathSync(sandbox.workspace));
  });

  it("CC reads the memory Pi wrote (same bytes, same layer)", async () => {
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, {
      action: "read",
      layer: "workspace",
      file: "MEMORY.md",
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const envelope = parseEnvelope(result);
    assert.equal(envelope.workspaceId, piWorkspaceId);
    const data = envelope.data as { content: string };
    assert.ok(data.content.includes(SHARED_MARKER), "Pi-written fact visible from CC");
  });

  it("both hosts' doctor reports agree on UUID, storage root, and decision branch", async () => {
    // CC doctor（经 MCP 工具面；决策分支＝PATH_MEMORY_ROOT 沙箱旋钮）。
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "doctor" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const ccReport = (parseEnvelope(result).data as { report: string }).report;
    assert.ok(ccReport.includes(`workspace ID：${piWorkspaceId}`), "CC doctor: same UUID");
    assert.ok(ccReport.includes(`storage root：${sandbox.storageRoot}`), "CC doctor: same root");
    assert.ok(ccReport.includes("storage 决策分支：PATH_MEMORY_ROOT"), "CC doctor: branch");
    assert.ok(ccReport.includes("- Claude Code：v"), "CC doctor: host name");

    // Pi doctor（shared 报告体＋Pi hostInfo——命令面同源）。
    const pi = buildPiSide(sandbox.storageRoot, sandbox.workspace);
    const piReport = buildDoctorReport(pi.runtime, pi.deps.hostInfo);
    assert.ok(piReport.includes(`workspace ID：${piWorkspaceId}`), "Pi doctor: same UUID");
    assert.ok(piReport.includes(`storage root：${sandbox.storageRoot}`), "Pi doctor: same root");
    assert.ok(piReport.includes("storage 决策分支：PATH_MEMORY_ROOT"), "Pi doctor: branch");
    assert.ok(piReport.includes("- Pi：v"), "Pi doctor: host name");
  });

  it("A/B isolation re-run against buildCcRuntime: two dirs = two agents, zero leakage", async () => {
    // A＝既有工作区（含私有事实）；B＝同 store 下另一个目录。
    const wsB = path.join(sandbox.root, "ws-b");
    fs.mkdirSync(wsB, { recursive: true });

    const pi = buildPiSide(sandbox.storageRoot, sandbox.workspace);
    pi.runtime.lastUserPrompt = EXPLICIT_PROMPT;
    await piAct(pi, {
      action: "write",
      layer: "workspace",
      file: "MEMORY.md",
      content: A_PRIVATE_FACT,
      reason: "A private fact for isolation check",
    } as MemoryActionParams);

    const env = sandboxEnv(sandbox.storageRoot);
    const ccA = buildCcRuntime({ cwd: sandbox.workspace, sessionId: "cc-ab-a", env });
    const ccB = buildCcRuntime({ cwd: wsB, sessionId: "cc-ab-b", env });
    assert.equal(ccA.runtime.workspaceId, piWorkspaceId, "A: same UUID again (re-entry)");
    assert.ok(ccB.runtime.workspaceId, "B bound");
    assert.notEqual(ccB.runtime.workspaceId, ccA.runtime.workspaceId, "two dirs = two UUIDs");

    const overlayA = ccA.runtime.overlayForTurn("", { isSessionStart: true }).text;
    const overlayB = ccB.runtime.overlayForTurn("", { isSessionStart: true }).text;
    assert.ok(overlayA.includes(A_PRIVATE_FACT), "A sees its own private fact");
    assert.ok(!overlayB.includes(A_PRIVATE_FACT), "B never sees A's private fact (AC-03)");
    assert.ok(!overlayB.includes(SHARED_MARKER), "B never sees A's workspace memory");
  });

  it("lastUserPrompt relay file keeps CC writes governed by the same intent heuristic", async () => {
    // 补充核对：CC 工具面在同一 store 上的写入也走同一意图门（§6.8）。
    saveLastUserPrompt(sandbox.storageRoot, sandbox.workspace, null, EXPLICIT_PROMPT);
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, {
      action: "write",
      layer: "workspace",
      file: "MEMORY.md",
      content: "CC-SIDE-APPEND-AFTER-PI",
      reason: "cross-host append",
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const envelope = parseEnvelope(result);
    assert.equal(envelope.workspaceId, piWorkspaceId, "still the same agent");
    assert.equal(envelope.outcome, "written");
  });
});
