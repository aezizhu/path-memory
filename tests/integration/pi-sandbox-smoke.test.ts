/**
 * Pi v0.84.1 真实进程沙箱冒烟（03-完整开发计划 Phase 6 "Pi 集成测试"）。
 *
 * 调用形态（每次都带沙箱前缀，加载源码扩展）：
 *   PI_CODING_AGENT_DIR=<sandbox>/agent-home pi -e <源码入口> --no-session -p ...
 *   PI_CODING_AGENT_DIR=<sandbox>/agent-home pi --mode json -e <源码入口> --no-session -p ...
 *
 * 断言真实 system context 与工具注册（经 fixtures/dump-context.ts 从
 * Pi 进程内落盘），不只 pi list：
 * - before_agent_start 链式 systemPrompt 含 "# Workspace Memory Context"
 *   与预置 Master 内容（真实注入面）；
 * - 工具面含 workspace_memory；命令面含全部 /memory-* 命令；
 * - workspace 解析并注册到沙箱中央存储（canonicalPath＝ws 目录）。
 *
 * 沙箱护栏：启动前硬断言解析 agent dir ≠ ~/.pi/agent；运行后断言真实
 * `~/.pi/agent/workspace-memory` 未被创建。模型 API key 仅从当前环境
 * 透传；模型调用失败（无 key／无额度）不影响注入面断言——
 * before_agent_start 在 provider 请求之前触发（实机验证）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MasterStore } from "../../src/core/services/master-store.js";
import { MEMORY_COMMANDS } from "../../src/adapters/pi/commands.js";
import { resolvePiBinary } from "../helpers/pi-bin.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(HERE, "..", "..");
const SANDBOX = path.join(SOURCE_ROOT, "tmp", "sandbox-s6");
const AGENT_HOME = path.join(SANDBOX, "agent-home");
const STORAGE_ROOT = path.join(AGENT_HOME, "workspace-memory");
const WS_A = path.join(SANDBOX, "ws-A");
const ENTRY = path.join(SOURCE_ROOT, "src", "index.ts");
const DUMP_EXT = path.join(HERE, "fixtures", "dump-context.ts");
const EVIDENCE_DIR = path.join(SOURCE_ROOT, "evidence");

const REAL_AGENT_DIR = path.resolve(os.homedir(), ".pi", "agent");
const REAL_WSM = path.join(REAL_AGENT_DIR, "workspace-memory");
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

const MASTER_MARKER = "SANDBOX-MASTER-MARKER-S6";

// 目标版本 pi（跳过仓库 node_modules/.bin 的 devDependency pi，AC-18）。
const PI_BIN = resolvePiBinary();

function piAvailable(): boolean {
  const probe = spawnSync(PI_BIN, ["--version"], { encoding: "utf-8" });
  return probe.status === 0;
}

interface SmokeRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly session: {
    cwd: string;
    mode: string;
    tools: string[];
    commands: string[];
  } | null;
  readonly prompt: string | null;
}

function runPi(label: string, extraArgs: string[]): SmokeRun {
  const dumpBase = path.join(SANDBOX, `dump-${label}`);
  for (const suffix of [".session.json", ".prompt.txt"]) {
    fs.rmSync(dumpBase + suffix, { force: true });
  }
  const result = spawnSync(
    PI_BIN,
    [...extraArgs, "-e", ENTRY, "-e", DUMP_EXT, "--no-session", "-p", "reply with exactly: OK"],
    {
      cwd: WS_A,
      encoding: "utf-8",
      timeout: 90_000,
      input: "",
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: AGENT_HOME,
        PI_WSM_TEST_DUMP: dumpBase,
      },
    },
  );
  let session: SmokeRun["session"] = null;
  try {
    session = JSON.parse(fs.readFileSync(`${dumpBase}.session.json`, "utf-8")) as SmokeRun["session"];
  } catch {
    session = null;
  }
  let prompt: string | null = null;
  try {
    prompt = fs.readFileSync(`${dumpBase}.prompt.txt`, "utf-8");
  } catch {
    prompt = null;
  }
  // 冒烟证据归档（真实输出，不加工）。
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(EVIDENCE_DIR, `S6-smoke-${label}.txt`),
    [
      `# S6 sandbox smoke (${label})`,
      `pi args: ${["-e", "<source>/src/index.ts", "-e", "<fixtures>/dump-context.ts", ...extraArgs, "--no-session", "-p", "…"].join(" ")}`,
      `exit status: ${String(result.status)}`,
      `session dump: ${session ? "captured" : "MISSING"}`,
      `prompt dump: ${prompt ? `captured (${prompt.length} bytes)` : "MISSING"}`,
      "",
      "── stderr（截断 2000）──",
      (result.stderr ?? "").slice(0, 2000),
      "",
      "── stdout（截断 2000）──",
      (result.stdout ?? "").slice(0, 2000),
    ].join("\n"),
  );
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", session, prompt };
}

function assertInjection(run: SmokeRun, expectedMode: string): void {
  assert.ok(run.session, "session dump 必须写出（扩展加载与注册面证据）");
  assert.equal(run.session!.mode, expectedMode);
  assert.ok(run.session!.tools.includes("workspace_memory"), "工具面必须含 workspace_memory");
  for (const name of MEMORY_COMMANDS) {
    assert.ok(run.session!.commands.includes(name), `命令面必须含 /${name}`);
  }
  assert.ok(run.prompt, "before_agent_start systemPrompt dump 必须写出（真实注入面证据）");
  const prompt = run.prompt!;
  assert.ok(prompt.includes("# Workspace Memory Context"), "真实 system context 必须含记忆标头");
  assert.ok(prompt.includes(MASTER_MARKER), "真实 system context 必须含预置 Master 内容");
  assert.ok(prompt.includes("Master: Protected Principles"));
  assert.ok(prompt.includes("## Memory Boundaries"));
  assert.match(prompt, UUID_RE, "注入段必须标注 workspace UUID 来源");
}

describe("Pi 沙箱冒烟（真实 pi 进程）", { skip: !piAvailable() ? "pi 可执行不存在" : false }, () => {
  const realWsmExistedBefore = fs.existsSync(REAL_WSM);

  before(() => {
    // 沙箱建立＋硬断言（绝不触真实 ~/.pi/agent）。
    assert.notEqual(path.resolve(AGENT_HOME), REAL_AGENT_DIR);
    fs.rmSync(SANDBOX, { recursive: true, force: true });
    fs.mkdirSync(AGENT_HOME, { recursive: true });
    fs.mkdirSync(WS_A, { recursive: true });
    // 独立 settings.json：显式 trust 策略；不复制真实 settings/memory。
    fs.writeFileSync(
      path.join(AGENT_HOME, "settings.json"),
      `${JSON.stringify({ defaultProjectTrust: "always" }, null, 2)}\n`,
    );
    // ws-A 自成 git root（避免解析回落到本仓库 root）。
    execFileSync("git", ["init", "-q"], { cwd: WS_A });
    fs.writeFileSync(path.join(WS_A, "README.md"), "sandbox ws-A\n");
    // 预置 Master 内容：注入断言以真实 store 写入为准（非 mock）。
    const master = new MasterStore(STORAGE_ROOT);
    master.ensureMaster();
    const load = master.load();
    assert.ok(load.ok);
    const write = master.write({
      fileName: "USER.md",
      content: `# User\n\n${MASTER_MARKER}\n`,
      baseRevision: load.value.manifest.revision,
      reason: "sandbox seed",
    });
    assert.ok(write.ok, `master seed failed: ${write.error}`);
  });

  after(() => {
    // 保留 tmp/sandbox-s6（gitignored）供人工核查；仅清理 dump 中间物。
  });

  it("print 模式：扩展加载、workspace 解析、工具注册、真实记忆注入", () => {
    const run = runPi("print", []);
    assertInjection(run, "print");

    // workspace 已注册到沙箱中央存储，canonicalPath＝ws-A。
    const registry = JSON.parse(
      fs.readFileSync(path.join(STORAGE_ROOT, "registry", "workspaces.json"), "utf-8"),
    ) as { workspaces: Record<string, { canonicalPath: string }> };
    const paths = Object.values(registry.workspaces).map((w) => w.canonicalPath);
    assert.ok(paths.includes(fs.realpathSync(WS_A)), "沙箱 Registry 必须含 ws-A");
  });

  it("json 模式：同一注入面成立（AC-18 本阶段模式矩阵）", () => {
    const run = runPi("json", ["--mode", "json"]);
    assertInjection(run, "json");
    // json 模式 stdout 为 NDJSON 事件流（模型可用时）；至少不得崩溃退出。
    assert.notEqual(run.status, null, "pi 进程必须在超时内退出");
  });

  it("沙箱护栏：真实 ~/.pi/agent/workspace-memory 未被本测试创建", () => {
    if (!realWsmExistedBefore) {
      assert.ok(!fs.existsSync(REAL_WSM), "真实用户存储绝不允许被沙箱测试创建");
    }
  });
});
