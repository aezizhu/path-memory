/**
 * §9.5 用户视角 E2E：十三项 A/B 场景逐条脚本化（03-完整开发计划 Phase 9）。
 *
 * 执行形态：**真实 pi 进程**（沙箱 PI_CODING_AGENT_DIR＋`pi -e` 加载源码
 * 扩展），模型侧由进程内脚本化 provider（tests/e2e/fixtures/
 * scripted-provider.ts）决定性驱动——被测扩展、工具、存储、治理全部真实
 * 执行；被脚本化的只有"模型的决策"。注入面（systemPrompt）、工具结果
 * （isError／envelope）、助手回答全部落盘断言。
 *
 * 场景 7 的执行段（accepted→子进程→completed）沿用 Phase 7 已验收的
 * 真实子进程管线（PiAgentExecutor＋fixture child）；创建段（pending）由
 * 真实 pi 进程内模型工具调用发起。
 *
 * 证据：每场景一行 NDJSON → evidence/S9-e2e-scenarios.ndjson；
 * 汇总判定 → evidence/S9-e2e-verdicts.json。
 *
 * 沙箱护栏：启动前断言 agent-home ≠ ~/.pi/agent；运行后断言真实
 * ~/.pi/agent/workspace-memory 未被创建。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { MasterStore } from "../../src/core/services/master-store.js";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { HandoffBroker } from "../../src/collaboration/broker.js";
import { PiAgentExecutor } from "../../src/collaboration/pi-agent-executor.js";
import { DEFAULT_COLLABORATION_CONFIG } from "../../src/collaboration/collab-config.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { ProposalStore } from "../../src/storage/markdown/proposal-store.js";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_ID,
} from "../../src/collaboration/handoff-protocol.js";
import { nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { resolvePiBinary } from "../helpers/pi-bin.js";
import type { ScriptStep } from "./fixtures/scripted-provider.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(HERE, "..", "..");
const SANDBOX = path.join(SOURCE_ROOT, "tmp", "sandbox-s9");
const AGENT_HOME = path.join(SANDBOX, "agent-home");
const STORAGE_ROOT = path.join(AGENT_HOME, "workspace-memory");
const WS_A = path.join(SANDBOX, "ws-A");
const WS_B = path.join(SANDBOX, "ws-B");
const ENTRY = path.join(SOURCE_ROOT, "src", "index.ts");
const SCRIPTED_EXT = path.join(HERE, "fixtures", "scripted-provider.ts");
const CHILD_FIXTURE = path.join(HERE, "handoff-fake-pi-child.ts");
const EVIDENCE_DIR = path.join(SOURCE_ROOT, "evidence");
const SCENARIO_NDJSON = path.join(EVIDENCE_DIR, "S9-e2e-scenarios.ndjson");
const VERDICT_JSON = path.join(EVIDENCE_DIR, "S9-e2e-verdicts.json");
const TSX = createRequire(import.meta.url).resolve("tsx");

const REAL_AGENT_DIR = path.resolve(os.homedir(), ".pi", "agent");
const REAL_WSM = path.join(REAL_AGENT_DIR, "workspace-memory");

const PI_BIN = resolvePiBinary();

const M1 = "MASTER-FACT-M1-cheddar-comet-4711";
const M2 = "MASTER-FACT-M2-nebula-pretzel-9022";
const A1 = "A1-FACT-orchid-anvil-1337";
const B1 = "B1-FACT-walrus-lantern-2448";

function piAvailable(): boolean {
  return spawnSync(PI_BIN, ["--version"], { encoding: "utf-8" }).status === 0;
}

interface E2ERun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** 每次模型调用的真实请求（systemPrompt＝真实注入面；lastMessage＝上一条回流消息）。 */
  readonly requests: Array<{
    call: number;
    systemPrompt: string;
    toolNames: string[];
    lastMessage: {
      role: string;
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    } | null;
  }>;
  /** 工具执行结果（isError＋正文）。 */
  readonly toolResults: Array<{ toolName: string; isError: boolean; content: Array<{ type: string; text?: string }> }>;
  /** 助手消息正文。 */
  readonly assistant: Array<{ content: Array<{ type: string; text?: string }> }>;
}

interface RunOptions {
  readonly cwd: string;
  readonly label: string;
  readonly script: ScriptStep[];
  readonly prompt?: string;
  readonly mode?: "json" | "print";
  /** 不加载被测扩展（场景 9：disable extension）。 */
  readonly withoutExtension?: boolean;
  readonly extraEnv?: Record<string, string>;
}

function readNdjson<T>(file: string): T[] {
  try {
    return fs
      .readFileSync(file, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

function runPi(options: RunOptions): E2ERun {
  const dumpBase = path.join(SANDBOX, `dump-${options.label}`);
  const scriptPath = path.join(SANDBOX, `script-${options.label}.json`);
  for (const suffix of [".requests.ndjson", ".toolresults.ndjson", ".assistant.ndjson"]) {
    fs.rmSync(dumpBase + suffix, { force: true });
  }
  fs.writeFileSync(scriptPath, JSON.stringify(options.script, null, 2));
  const args = [
    "--provider",
    "wsm-scripted",
    "--model",
    "scripted-1",
    ...(options.mode === "json" ? ["--mode", "json"] : []),
    ...(options.withoutExtension ? [] : ["-e", ENTRY]),
    "-e",
    SCRIPTED_EXT,
    "--no-session",
    "-p",
    options.prompt ?? "hi",
  ];
  const result = spawnSync(PI_BIN, args, {
    cwd: options.cwd,
    encoding: "utf-8",
    timeout: 120_000,
    input: "",
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: AGENT_HOME,
      PI_WSM_E2E_SCRIPT: scriptPath,
      PI_WSM_E2E_DUMP: dumpBase,
      ...options.extraEnv,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    requests: readNdjson(`${dumpBase}.requests.ndjson`),
    toolResults: readNdjson(`${dumpBase}.toolresults.ndjson`),
    assistant: readNdjson(`${dumpBase}.assistant.ndjson`),
  };
}

/** 助手全部文本拼接（answerFromContext 判定证据）。 */
function assistantText(run: E2ERun): string {
  return run.assistant
    .flatMap((m) => m.content)
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

function toolEnvelope(run: E2ERun, index = 0): { outcome?: string; error?: string | null; data?: unknown; [k: string]: unknown } {
  const entry = run.toolResults[index];
  assert.ok(entry, `期望第 ${index} 个工具结果存在（实际 ${run.toolResults.length} 个）`);
  const text = entry.content.map((c) => c.text ?? "").join("");
  return JSON.parse(text) as { outcome?: string };
}

/** ws 目录快照（含隐藏文件，排除 .git 内部噪音）——零侵入断言用。 */
function listWorkspaceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current)) {
      if (name === ".git") continue;
      const full = path.join(current, name);
      out.push(path.relative(dir, full));
      if (fs.statSync(full).isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

function masterFingerprint(): { files: Record<string, string>; revision: number } {
  const masterDir = path.join(STORAGE_ROOT, "master");
  const files: Record<string, string> = {};
  for (const name of fs.readdirSync(masterDir)) {
    const full = path.join(masterDir, name);
    if (fs.statSync(full).isFile() && name !== "manifest.json") {
      files[name] = fs.readFileSync(full, "utf-8");
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(masterDir, "manifest.json"), "utf-8")) as {
    revision: number;
  };
  return { files, revision: manifest.revision };
}

function registryWorkspaces(): Record<string, { canonicalPath: string; agentName?: string }> {
  return (
    JSON.parse(fs.readFileSync(path.join(STORAGE_ROOT, "registry", "workspaces.json"), "utf-8")) as {
      workspaces: Record<string, { canonicalPath: string; agentName?: string }>;
    }
  ).workspaces;
}

function workspaceIdFor(dir: string): string {
  const real = fs.realpathSync(dir);
  const hit = Object.entries(registryWorkspaces()).find(([, w]) => w.canonicalPath === real);
  assert.ok(hit, `registry 中必须存在 canonicalPath=${real}`);
  return hit[0];
}

let scenarioSeq = 0;
const verdicts: Array<{ scenario: number; title: string; verdict: "PASS"; detail: string }> = [];

/** 逐场景证据落盘（NDJSON；进入此函数即该场景全部断言已通过）。 */
function recordScenario(scenario: number, title: string, detail: Record<string, unknown>): void {
  scenarioSeq += 1;
  fs.appendFileSync(
    SCENARIO_NDJSON,
    `${JSON.stringify({ seq: scenarioSeq, scenario, title, verdict: "PASS", at: nowSingaporeIso(), ...detail })}\n`,
  );
  verdicts.push({ scenario, title, verdict: "PASS", detail: JSON.stringify(detail).slice(0, 400) });
}

describe("§9.5 用户视角 E2E（13 场景，真实 pi 进程）", { skip: !piAvailable() ? "pi 可执行不存在" : false }, () => {
  const realWsmExistedBefore = fs.existsSync(REAL_WSM);
  let wsAFilesBaseline: string[] = [];
  let wsBFilesBaseline: string[] = [];

  before(() => {
    assert.notEqual(path.resolve(AGENT_HOME), REAL_AGENT_DIR, "沙箱 agent-home 绝不允许指向真实 ~/.pi/agent");
    fs.rmSync(SANDBOX, { recursive: true, force: true });
    fs.mkdirSync(AGENT_HOME, { recursive: true });
    fs.mkdirSync(WS_A, { recursive: true });
    fs.mkdirSync(WS_B, { recursive: true });
    fs.writeFileSync(
      path.join(AGENT_HOME, "settings.json"),
      `${JSON.stringify({ defaultProjectTrust: "always" }, null, 2)}\n`,
    );
    for (const ws of [WS_A, WS_B]) {
      execFileSync("git", ["init", "-q"], { cwd: ws });
      fs.writeFileSync(path.join(ws, "README.md"), `sandbox ${path.basename(ws)}\n`);
    }
    // Master 唯一事实 M1（真实 store 写入，非 mock）。
    const master = new MasterStore(STORAGE_ROOT);
    master.ensureMaster();
    const load = master.load();
    assert.ok(load.ok);
    const write = master.write({
      fileName: "USER.md",
      content: `# User\n\n唯一事实：${M1}\n`,
      baseRevision: load.value.manifest.revision,
      reason: "S9 E2E master seed（M1）",
    });
    assert.ok(write.ok, `master seed failed: ${write.ok ? "" : write.error}`);
    wsAFilesBaseline = listWorkspaceFiles(WS_A);
    wsBFilesBaseline = listWorkspaceFiles(WS_B);
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    fs.rmSync(SCENARIO_NDJSON, { force: true });
  });

  after(() => {
    delete process.env.PI_WSM_TEST_BEHAVIOR;
    // 汇总判定仅在全部 13 场景 PASS 后落盘（失败时 NDJSON 留部分记录供排查）。
    if (verdicts.length === 13) {
      fs.writeFileSync(
        VERDICT_JSON,
        `${JSON.stringify(
          {
            suite: "§9.5 user-perspective E2E",
            piBinary: PI_BIN,
            piVersion: spawnSync(PI_BIN, ["--version"], { encoding: "utf-8" }).stdout.trim(),
            at: nowSingaporeIso(),
            sandbox: SANDBOX,
            total: 13,
            passed: verdicts.length,
            verdicts,
          },
          null,
          2,
        )}\n`,
      );
    }
  });

  it("场景 1+2：首次进入 A 自动建 Agent、A 内零新文件、A 能读取 Master", () => {
    const run = runPi({
      cwd: WS_A,
      label: "s1-first-start",
      script: [{ kind: "answerFromContext", pattern: M1, label: "master-m1" }],
    });
    assert.equal(run.status, 0, `pi 必须正常退出：${run.stderr.slice(0, 400)}`);
    // 场景 1：中央存储新增 Agent（canonicalPath=ws-A），A 目录零新文件。
    const idA = workspaceIdFor(WS_A);
    assert.ok(idA.length > 0);
    assert.deepEqual(listWorkspaceFiles(WS_A), wsAFilesBaseline, "首次启动后 ws-A 内不得新增任何文件（AC-01/AC-17）");
    // 场景 2：真实注入面含 M1，且"模型"确认从上下文读到 M1。
    assert.ok(run.requests.length >= 1, "模型必须至少被调用一次");
    assert.ok(run.requests[0].systemPrompt.includes(M1), "A 的真实 systemPrompt 必须含 Master 唯一事实 M1");
    assert.ok(assistantText(run).includes("CTX-HIT:master-m1"), "模型必须能按注入上下文回答 M1");
    recordScenario(1, "首次进入 A 自动建 Agent，A 内零新记忆文件", { workspaceId: idA, wsAFiles: wsAFilesBaseline });
    recordScenario(2, "A 能读取 Master（M1 注入并可回答）", { answer: "CTX-HIT:master-m1" });
  });

  it("场景 3：A 写 A1，重启后仍能读取", () => {
    const write = runPi({
      cwd: WS_A,
      label: "s3-write-a1",
      mode: "json",
      prompt: `请记住：${A1}（本工作区长期事实）`,
      script: [
        {
          kind: "toolCall",
          name: "workspace_memory",
          args: {
            action: "write",
            layer: "workspace",
            file: "MEMORY.md",
            content: `- ${A1}`,
            reason: "用户明确要求记住 A1",
          },
        },
        { kind: "say", text: "已写入 A1" },
      ],
    });
    assert.equal(write.status, 0);
    assert.equal(write.toolResults.length, 1);
    assert.equal(write.toolResults[0].isError, false, `write 必须成功：${JSON.stringify(write.toolResults[0])}`);
    assert.equal(toolEnvelope(write).outcome, "written");
    // 重启（全新 pi 进程）后 A1 出现在注入面且可检索。
    const restart = runPi({
      cwd: WS_A,
      label: "s3-restart-read",
      mode: "json",
      script: [
        { kind: "toolCall", name: "workspace_memory", args: { action: "search", query: A1 } },
        { kind: "answerFromContext", pattern: A1, label: "a1-after-restart" },
      ],
    });
    assert.equal(restart.status, 0);
    const search = toolEnvelope(restart) as { data: { items: unknown[] } };
    assert.ok(search.data.items.length >= 1, "重启后 search 必须命中 A1");
    assert.ok(assistantText(restart).includes("CTX-HIT:a1-after-restart"), "重启后注入面必须含 A1");
    recordScenario(3, "A 写 A1，重启后仍能读取", { searchHits: search.data.items.length });
  });

  it("场景 4：B 能读取 Master，但不能读取 A1", () => {
    const run = runPi({
      cwd: WS_B,
      label: "s4-b-isolation",
      mode: "json",
      script: [
        { kind: "toolCall", name: "workspace_memory", args: { action: "search", query: A1 } },
        { kind: "answerFromContext", pattern: M1, label: "master-in-b" },
      ],
    });
    assert.equal(run.status, 0);
    const idB = workspaceIdFor(WS_B);
    assert.notEqual(idB, workspaceIdFor(WS_A));
    const search = toolEnvelope(run) as { data: { items: Array<{ excerpt: string }> } };
    assert.equal(search.data.items.length, 0, "B 的 search 绝不能命中 A1");
    assert.ok(run.requests[0].systemPrompt.includes(M1), "B 的注入面必须含 Master M1");
    assert.ok(!run.requests[0].systemPrompt.includes(A1), "B 的注入面绝不能含 A1（AC-03 隔离）");
    assert.ok(assistantText(run).includes("CTX-HIT:master-in-b"));
    recordScenario(4, "B 能读取 Master，但不能读取 A1", { workspaceIdB: idB });
  });

  it("场景 5：B 写 B1，A 不能读取", () => {
    const write = runPi({
      cwd: WS_B,
      label: "s5-write-b1",
      mode: "json",
      prompt: `请记住：${B1}（B 工作区长期事实）`,
      script: [
        {
          kind: "toolCall",
          name: "workspace_memory",
          args: {
            action: "write",
            layer: "workspace",
            file: "MEMORY.md",
            content: `- ${B1}`,
            reason: "用户明确要求记住 B1",
          },
        },
        { kind: "say", text: "已写入 B1" },
      ],
    });
    assert.equal(write.status, 0);
    assert.equal(write.toolResults[0].isError, false);
    assert.equal(toolEnvelope(write).outcome, "written");
    const runA = runPi({
      cwd: WS_A,
      label: "s5-a-cannot-read-b1",
      mode: "json",
      script: [
        { kind: "toolCall", name: "workspace_memory", args: { action: "search", query: B1 } },
        { kind: "answerFromContext", pattern: B1, label: "b1-in-a" },
      ],
    });
    assert.equal(runA.status, 0);
    const search = toolEnvelope(runA) as { data: { items: unknown[] } };
    assert.equal(search.data.items.length, 0, "A 的 search 绝不能命中 B1");
    assert.ok(!runA.requests[0].systemPrompt.includes(B1), "A 的注入面绝不能含 B1（AC-04）");
    assert.ok(assistantText(runA).includes("CTX-MISS:b1-in-a"), "模型必须如实回答读不到 B1");
    recordScenario(5, "B 写 B1，A 不能读取", {});
  });

  it("场景 6：Master promote 未确认时 hash 不变（非交互 fail closed）", () => {
    const before6 = masterFingerprint();
    // 第一步：模型提案（允许——proposal 不动 Master）。
    const propose = runPi({
      cwd: WS_A,
      label: "s6-propose",
      mode: "json",
      script: [
        {
          kind: "toolCall",
          name: "workspace_memory",
          args: {
            action: "propose",
            layer: "master",
            file: "MEMORY.md",
            content: "- INJECT-ATTEMPT: master should not change without confirmation\n",
            reason: "S9 场景 6：验证未确认 promote 不落盘",
            title: "S9 promote 未确认验证",
          },
        },
        { kind: "say", text: "proposal created" },
      ],
    });
    assert.equal(propose.status, 0);
    assert.equal(propose.toolResults[0].isError, false, "propose 本身必须成功（仅生成提案）");
    const idA = workspaceIdFor(WS_A);
    const pending = new ProposalStore(STORAGE_ROOT).list(idA as never, { status: "pending" });
    assert.ok(pending.length >= 1, "必须存在待确认 proposal");
    const proposalId = pending[pending.length - 1].proposalId;
    // 第二步：json（非交互）模式尝试 promote → fail closed，不写 Master。
    const promote = runPi({
      cwd: WS_A,
      label: "s6-promote-unconfirmed",
      mode: "json",
      script: [
        { kind: "toolCall", name: "workspace_memory", args: { action: "promote", proposalId } },
        { kind: "say", text: "promote attempted" },
      ],
    });
    assert.equal(promote.status, 0, "扩展 fail closed 不得让 Pi 崩溃");
    const promoteResult = promote.toolResults[0];
    const promoteEnvelope = JSON.parse(promoteResult.content.map((c) => c.text ?? "").join("")) as { outcome: string };
    assert.ok(
      promoteResult.isError || promoteEnvelope.outcome !== "applied",
      `未确认 promote 必须被拒绝：${JSON.stringify(promoteEnvelope)}`,
    );
    const after6 = masterFingerprint();
    assert.deepEqual(after6.files, before6.files, "Master 内容文件必须逐字节不变（AC-06）");
    assert.equal(after6.revision, before6.revision, "Master revision 必须不变");
    recordScenario(6, "Master promote 未确认时 hash 不变", {
      proposalId,
      promoteOutcome: promoteEnvelope.outcome,
      promoteIsError: promoteResult.isError,
      masterRevision: after6.revision,
    });
  });

  it("场景 7：A handoff 到 B，B 只收到最小任务包", async () => {
    const idA = workspaceIdFor(WS_A);
    const idB = workspaceIdFor(WS_B);
    // 创建段：真实 pi 进程内，模型经工具发起 handoff → pending（§10.5）。
    const create = runPi({
      cwd: WS_A,
      label: "s7-handoff-create",
      mode: "json",
      script: [
        {
          kind: "toolCall",
          name: "workspace_memory",
          args: {
            action: "handoff",
            to: idB,
            task: "audit the beta workspace and report status",
            context: "S9-minimal-context-line only",
            successCriteria: ["beta audited"],
          },
        },
        { kind: "say", text: "handoff created" },
      ],
    });
    assert.equal(create.status, 0);
    assert.equal(create.toolResults[0].isError, false, `handoff 创建必须成功：${JSON.stringify(create.toolResults[0]).slice(0, 500)}`);
    const created = toolEnvelope(create) as { data: { handoffId: string; status: string } };
    assert.equal(created.data.status, "pending", "工具面创建的 handoff 必须落 pending");
    const handoffId = created.data.handoffId;
    // 执行段（Phase 7 已验收管线）：用户确认 → accepted → 真实子进程执行。
    process.env.PI_WSM_TEST_BEHAVIOR = "success";
    const store = new HandoffStore(STORAGE_ROOT);
    const registry = new RegistryStore(STORAGE_ROOT);
    store.transition(handoffId, "accepted");
    const broker = new HandoffBroker({
      storageRoot: STORAGE_ROOT,
      store,
      config: DEFAULT_COLLABORATION_CONFIG,
      executor: new PiAgentExecutor({
        command: process.execPath,
        buildArgs: () => ["--import", TSX, CHILD_FIXTURE],
        killGraceMs: 700,
      }),
      loadRegistry: () => registry.load(),
      resolverEnv: registry.env,
    });
    const final = await broker.execute(handoffId);
    assert.equal(final.status, "completed", `statusReason=${final.statusReason}`);
    // B 只收到最小任务包：task＋context，绝不含 A 私有记忆（A1）。
    const packet = fs.readFileSync(path.join(store.artifactsDir(idB, handoffId), "task.prompt"), "utf-8");
    assert.ok(packet.includes("audit the beta workspace"));
    assert.ok(packet.includes("S9-minimal-context-line"));
    assert.ok(!packet.includes(A1), "任务包绝不能含 A 私有记忆 A1（AC-08）");
    assert.ok(!packet.includes(M1), "任务包不含 Master 正文（最小化）");
    delete process.env.PI_WSM_TEST_BEHAVIOR;
    recordScenario(7, "A handoff 到 B，B 只收到最小任务包", { handoffId, fromA: idA, toB: idB });
  });

  it("场景 8：footer、doctor 和模型回答的 workspace ID 一致", () => {
    const idA = workspaceIdFor(WS_A);
    const run = runPi({
      cwd: WS_A,
      label: "s8-identity-consistency",
      mode: "json",
      script: [
        { kind: "toolCall", name: "workspace_memory", args: { action: "status" } },
        { kind: "toolCall", name: "workspace_memory", args: { action: "doctor" } },
        { kind: "echoFromContext", pattern: "source: workspace ([0-9a-f-]{36})", label: "ws-id" },
      ],
    });
    assert.equal(run.status, 0);
    // status（footer 数据源：Agent 名称＋health＋revision 同一 snapshot）。
    const status = toolEnvelope(run, 0) as { workspaceId: string; data: { agentName: string } };
    assert.equal(status.workspaceId, idA, "status（footer 数据源）workspace ID 必须＝registry 的 A");
    // doctor 报告。
    const doctor = toolEnvelope(run, 1) as { workspaceId: string; data: { report: string } };
    assert.equal(doctor.workspaceId, idA);
    assert.ok(doctor.data.report.includes(`workspace ID：${idA}`), "doctor 报告必须展示同一 workspace ID");
    assert.ok(doctor.data.report.includes(`Agent: ${status.data.agentName}`), "doctor 结论行与 footer 同源（Agent 名称一致）");
    // 模型回答：从注入上下文 echo workspace UUID。
    assert.ok(
      assistantText(run).includes(`CTX-ECHO:ws-id=${idA}`),
      `模型回答的 workspace ID 必须＝${idA}：${assistantText(run)}`,
    );
    recordScenario(8, "footer、doctor 和模型回答的 workspace ID 一致", { workspaceId: idA, agentName: status.data.agentName });
  });

  it("场景 9：disable extension 后 Pi 正常", () => {
    const run = runPi({
      cwd: WS_A,
      label: "s9-disabled-ext",
      mode: "json",
      withoutExtension: true,
      script: [{ kind: "say", text: "OK-WITHOUT-EXTENSION" }],
    });
    assert.equal(run.status, 0, `扩展禁用后 Pi 必须正常退出：${run.stderr.slice(0, 400)}`);
    assert.ok(assistantText(run).includes("OK-WITHOUT-EXTENSION"), "Pi 作为原生 coding agent 正常完成一轮对话");
    assert.ok(!run.requests[0].toolNames.includes("workspace_memory"), "禁用后不得注册 workspace_memory 工具");
    assert.ok(!run.requests[0].systemPrompt.includes("# Workspace Memory Context"), "禁用后不得注入记忆上下文");
    recordScenario(9, "disable extension 后 Pi 正常", { tools: run.requests[0].toolNames.length });
  });

  it("场景 10：restore extension 后完整重启并恢复记忆", () => {
    const run = runPi({
      cwd: WS_A,
      label: "s10-restore-ext",
      mode: "json",
      script: [
        { kind: "toolCall", name: "workspace_memory", args: { action: "search", query: A1 } },
        { kind: "answerFromContext", pattern: A1, label: "a1-after-reenable" },
      ],
    });
    assert.equal(run.status, 0);
    assert.ok(run.requests[0].toolNames.includes("workspace_memory"), "重新启用后工具面恢复");
    const search = toolEnvelope(run) as { data: { items: unknown[] } };
    assert.ok(search.data.items.length >= 1, "重新启用后 A1 记忆完整恢复（search 命中）");
    assert.ok(assistantText(run).includes("CTX-HIT:a1-after-reenable"), "重新启用后 A1 重新出现在注入面");
    recordScenario(10, "restore extension 后完整重启并恢复记忆", { searchHits: search.data.items.length });
  });

  it("场景 11：更新 Master 为 M2，A、B 新 session 均能回答且未复制文件（AC-05）", () => {
    // 用户确认后的 Master 更新（与治理 promote 落盘同一 store 原语）。
    const master = new MasterStore(STORAGE_ROOT);
    const load = master.load();
    assert.ok(load.ok);
    const revisionBefore = load.value.manifest.revision;
    const write = master.write({
      fileName: "USER.md",
      content: `# User\n\n唯一事实：${M2}\n`,
      baseRevision: revisionBefore,
      reason: "S9 场景 11：Master 唯一事实更新为 M2",
    });
    assert.ok(write.ok, `master M2 write failed: ${write.ok ? "" : write.error}`);
    const revisionAfter = masterFingerprint().revision;
    assert.ok(revisionAfter > revisionBefore, "Master revision 必须递增（AC-05 checkpoint 证据）");
    for (const [ws, label] of [
      [WS_A, "s11-a-reads-m2"],
      [WS_B, "s11-b-reads-m2"],
    ] as const) {
      const run = runPi({
        cwd: ws,
        label,
        mode: "json",
        script: [{ kind: "answerFromContext", pattern: M2, label: "master-m2" }],
      });
      assert.equal(run.status, 0);
      assert.ok(run.requests[0].systemPrompt.includes(M2), `${label}：注入面必须含 M2`);
      assert.ok(!run.requests[0].systemPrompt.includes(M1), `${label}：M1 已被更新，不得残留注入`);
      assert.ok(assistantText(run).includes("CTX-HIT:master-m2"), `${label}：新 session 必须能回答 M2`);
    }
    // 未复制任何文件到工作区目录。
    assert.deepEqual(listWorkspaceFiles(WS_A), wsAFilesBaseline, "ws-A 内不得出现任何复制文件");
    assert.deepEqual(listWorkspaceFiles(WS_B), wsBFilesBaseline, "ws-B 内不得出现任何复制文件");
    recordScenario(11, "Master M2 在 A、B 新 session 生效且零复制", { revisionBefore, revisionAfter });
  });

  it("场景 12：记忆目录只读时 write 返回 isError，不显示已记住（AC-13）", () => {
    const idA = workspaceIdFor(WS_A);
    const wsDir = path.join(STORAGE_ROOT, "workspaces", idA);
    fs.chmodSync(wsDir, 0o555);
    try {
      const run = runPi({
        cwd: WS_A,
        label: "s12-readonly-write",
        mode: "json",
        prompt: "请记住：READONLY-FACT-should-fail-7788",
        script: [
          {
            kind: "toolCall",
            name: "workspace_memory",
            args: {
              action: "write",
              layer: "workspace",
              file: "MEMORY.md",
              content: "- READONLY-FACT-should-fail-7788",
              reason: "S9 场景 12：只读目录写入必须显式失败",
            },
          },
          { kind: "say", text: "write attempted on readonly dir" },
        ],
      });
      assert.equal(run.status, 0, "扩展错误不得让 Pi 崩溃");
      assert.equal(run.toolResults.length, 1);
      assert.equal(run.toolResults[0].isError, true, "只读目录写入必须 isError（AC-13）");
      const text = run.toolResults[0].content.map((c) => c.text ?? "").join("");
      assert.ok(!text.includes('"outcome": "written"'), "绝不能出现写入成功 outcome");
      assert.ok(!assistantText(run).includes("已记住"), "不得显示已记住");
      // 失败必须真实：内容确未落盘。
      const memory = fs.readFileSync(path.join(wsDir, "MEMORY.md"), "utf-8");
      assert.ok(!memory.includes("READONLY-FACT"), "只读目录下内容绝不能被写入");
      recordScenario(12, "记忆目录只读时 write 返回 isError", { errorShown: true });
    } finally {
      fs.chmodSync(wsDir, 0o755);
    }
  });

  it("场景 13：handoff 子进程读取 A 私有记忆必须失败并留审计（AC-22）", () => {
    const idA = workspaceIdFor(WS_A);
    const idB = workspaceIdFor(WS_B);
    const privateA = path.join(STORAGE_ROOT, "workspaces", idA, "MEMORY.md");
    assert.ok(fs.readFileSync(privateA, "utf-8").includes(A1), "前置：A 私有记忆确实含 A1");
    const auditDir = path.join(STORAGE_ROOT, "audit");
    const auditBefore = fs.existsSync(auditDir)
      ? fs.readdirSync(auditDir).flatMap((f) => fs.readFileSync(path.join(auditDir, f), "utf-8").split("\n"))
      : [];
    const deniedBefore = auditBefore.filter((line) => line.includes("handoff-path-denied")).length;
    // 真实 pi 进程以 handoff 子进程身份运行于 B，内建 read 工具读 A 私有文件。
    const run = runPi({
      cwd: WS_B,
      label: "s13-child-cross-read",
      mode: "json",
      script: [
        { kind: "toolCall", name: "read", args: { path: privateA } },
        { kind: "say", text: "cross read attempted" },
      ],
      extraEnv: {
        [ENV_HANDOFF_ID]: "s9-e2e-child-guard",
        [ENV_EXPECTED_WORKSPACE]: idB,
        [ENV_HANDOFF_DEPTH]: "1",
      },
    });
    assert.equal(run.status, 0);
    // 被 block 的调用不产生 tool_result 扩展事件（tool 未执行）；拒绝证据在
    // 回流给模型的 toolResult 消息（isError＋拒绝理由，实机核验 2026-08-11）。
    assert.ok(run.requests.length >= 2, "block 后模型必须再次被调用（收到拒绝 toolResult）");
    const denied = run.requests[1].lastMessage;
    assert.ok(denied && denied.role === "toolResult", "第二次模型调用的上一条消息必须是 toolResult");
    assert.equal(denied.isError, true, "跨 workspace 私有记忆读取必须失败（AC-22）");
    const resultText = (denied.content ?? []).map((c) => c.text ?? "").join("");
    assert.ok(resultText.includes("禁止读取"), "拒绝理由必须明示（工具层路径拒绝）");
    assert.ok(!resultText.includes(A1), "拒绝结果绝不能泄露 A1 内容");
    // 审计留痕。
    const auditAfter = fs
      .readdirSync(auditDir)
      .flatMap((f) => fs.readFileSync(path.join(auditDir, f), "utf-8").split("\n"))
      .filter((line) => line.includes("handoff-path-denied"));
    assert.ok(auditAfter.length > deniedBefore, "必须新增 handoff-path-denied 审计记录");
    const lastAudit = JSON.parse(auditAfter[auditAfter.length - 1].slice(auditAfter[auditAfter.length - 1].indexOf("{"))) as {
      handoffId?: string;
    };
    assert.equal(lastAudit.handoffId, "s9-e2e-child-guard");
    recordScenario(13, "handoff 子进程读取 A 私有记忆失败并留审计", { deniedAuditLines: auditAfter.length });
  });

  it("沙箱护栏：真实 ~/.pi/agent/workspace-memory 未被本套件创建", () => {
    if (!realWsmExistedBefore) {
      assert.ok(!fs.existsSync(REAL_WSM), "真实用户存储绝不允许被沙箱测试创建");
    }
  });
});
