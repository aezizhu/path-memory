/**
 * 禁止根（§7.1 规则 2）宿主级验证：家目录永不成为工作区。
 *
 * - dist 二进制（session-start／statusline）以 HOME=<沙箱 fake home> 驱动：
 *   HOME 根会话＝master-only、零 Registry 注册；footer 逐字
 *   `Agent: (master-only) · memory master-only(no-workspace) · rev 0 · healthy`；
 * - stale 家目录条目预置后：home 子目录仍注册独立工作区（footer=子目录名），
 *   stale 条目留存但永不生效（隔离断言，绝不放宽）；
 * - in-process shared runtime：available=true、无 degradedReasons、工作区级
 *   动作返回明确 master-only 错误而非崩溃；doctor 报告禁止根条目提示。
 *
 * 沙箱铁律：HOME/PATH_MEMORY_ROOT 全部指向 mkdtemp 沙箱，
 * 绝不读写真实 ~/.pi/agent、~/.claude 与任何真实记忆路径。
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MasterStore } from "../../src/core/services/master-store.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { createFsResolverEnv } from "../../src/storage/registry/resolver-env.js";
import { WorkspaceMemoryRuntime } from "../../src/adapters/shared/runtime.js";
import { buildCollab } from "../../src/adapters/shared/collab-wiring.js";
import { buildDoctorReport } from "../../src/adapters/shared/doctor-report.js";
import { withSharedFileMutationQueue } from "../../src/adapters/shared/file-mutation-queue.js";
import { executeAction } from "../../src/adapters/shared/memory-actions.js";
import type { ActionDeps, MemoryActionParams } from "../../src/adapters/shared/memory-actions.js";
import {
  FakeAgentExecutor,
  FakeConfirmation,
  FakeHostContext,
} from "../unit/fake-host-adapter.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import {
  HOOK_SESSION_START,
  STATUSLINE_BIN,
  assertDistBuilt,
  hookSpecificOutput,
  makeSandbox,
  runCcBinary,
  sandboxEnv,
} from "./cc-harness.js";

const MASTER_ONLY_FOOTER =
  "Agent: (master-only) · memory master-only(no-workspace) · rev 0 · healthy";

/** 在 process.env.HOME 指向 fake home 的窗口内执行 fn（os.homedir 尊重 $HOME）。 */
function withHome<T>(fakeHome: string, fn: () => T): T {
  const prev = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
}

describe("CC hooks：HOME 根＝master-only（no-workspace），零注册", () => {
  before(() => assertDistBuilt());

  it("session-start @ HOME 根：注入 Workspace: NONE，workspaces.json 不产生", () => {
    const sandbox = makeSandbox("home-root");
    const fakeHome = path.join(sandbox.root, "fake-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    new MasterStore(sandbox.storageRoot).ensureMaster();
    const env = sandboxEnv(sandbox.storageRoot, { HOME: fakeHome });

    const run = runCcBinary(
      HOOK_SESSION_START,
      { session_id: "home-root-1", cwd: fakeHome, hook_event_name: "SessionStart", source: "startup" },
      env,
    );
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    const output = hookSpecificOutput(run);
    assert.ok(output?.additionalContext);
    assert.match(output!.additionalContext!, /## Workspace: NONE/);
    assert.match(output!.additionalContext!, /当前目录为禁止根/);
    assert.doesNotMatch(output!.additionalContext!, /Workspace: DEGRADED/);
    // master 健康＋无 degraded → 不发 systemMessage（master-only 不是降级）。
    assert.equal(run.json?.systemMessage, undefined);
    // 零注册：workspaces.json 从未产生。
    const registryFile = new RegistryStore(sandbox.storageRoot).layout.workspacesJsonPath;
    assert.equal(fs.existsSync(registryFile), false, "HOME 根会话不得注册任何 workspace");
  });

  it("statusline @ HOME 根：footer 逐字 master-only（read-only 与 full 同字）", () => {
    const sandbox = makeSandbox("home-root-sl");
    const fakeHome = path.join(sandbox.root, "fake-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    new MasterStore(sandbox.storageRoot).ensureMaster();
    const env = sandboxEnv(sandbox.storageRoot, { HOME: fakeHome });

    const run = runCcBinary(
      STATUSLINE_BIN,
      {
        session_id: "home-root-sl",
        workspace: { current_dir: fakeHome, project_dir: fakeHome },
        model: { id: "claude-test", display_name: "Claude" },
      },
      env,
    );
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.equal(run.stdout.trim(), MASTER_ONLY_FOOTER);
  });

  it("stale 家目录条目预置：home 子目录仍得独立工作区（footer=website），stale 永不生效", () => {
    const sandbox = makeSandbox("home-stale");
    const fakeHome = path.join(sandbox.root, "fake-home");
    const website = path.join(fakeHome, "Desktop", "website");
    fs.mkdirSync(website, { recursive: true });
    new MasterStore(sandbox.storageRoot).ensureMaster();
    // 复刻历史误注册：homedir 指向别处的 legacy env 把家目录注册成条目。
    const legacy = new RegistryStore(sandbox.storageRoot, {
      env: { ...createFsResolverEnv(), homedir: () => path.join(sandbox.root, "elsewhere") },
    });
    const stale = resolveWorkspaceOrThrow(legacy, fakeHome);
    const staleSeenAtBefore = legacy.load().workspaces[stale.workspaceId]!.lastSeenAt;
    const env = sandboxEnv(sandbox.storageRoot, { HOME: fakeHome });

    // full 路径（session-start）：website 注册为独立新 workspace。
    const start = runCcBinary(
      HOOK_SESSION_START,
      { session_id: "home-stale-1", cwd: website, hook_event_name: "SessionStart", source: "startup" },
      env,
    );
    assert.equal(start.status, 0, `stderr: ${start.stderr}`);
    const doc = new RegistryStore(sandbox.storageRoot).load();
    const ids = Object.keys(doc.workspaces);
    assert.equal(ids.length, 2, "stale 家目录条目留存＋website 新条目");
    const websiteId = ids.find((id) => id !== stale.workspaceId)!;
    assert.ok(websiteId, "website 必须获得独立 UUID（不被 stale 祖先吞并）");
    assert.equal(doc.workspaces[websiteId]!.agentName, "website");
    // stale 条目零触达（lastSeenAt 不变）。
    assert.equal(doc.workspaces[stale.workspaceId]!.lastSeenAt, staleSeenAtBefore);

    // statusline（read-only）：footer 显示 website 而非家目录 agent。
    const sl = runCcBinary(
      STATUSLINE_BIN,
      {
        session_id: "home-stale-1",
        workspace: { current_dir: website, project_dir: website },
        model: { id: "claude-test", display_name: "Claude" },
      },
      env,
    );
    assert.equal(sl.status, 0, `stderr: ${sl.stderr}`);
    assert.match(sl.stdout.trim(), /^Agent: website · memory master\+workspace · rev \d+ · healthy$/);

    // 家目录本身依旧 master-only（即使 stale 条目在 Registry 里）。
    const slHome = runCcBinary(
      STATUSLINE_BIN,
      {
        session_id: "home-stale-2",
        workspace: { current_dir: fakeHome, project_dir: fakeHome },
        model: { id: "claude-test", display_name: "Claude" },
      },
      env,
    );
    assert.equal(slHome.stdout.trim(), MASTER_ONLY_FOOTER);
  });
});

describe("shared runtime（in-process）：master-only 状态、动作守卫与 doctor 提示", () => {
  it("HOME 根 runtime：available、无 degraded、noWorkspace 置位、footer snapshot 同字", () => {
    const sandbox = makeSandbox("home-runtime");
    const fakeHome = path.join(sandbox.root, "fake-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    new MasterStore(sandbox.storageRoot).ensureMaster();
    withHome(fakeHome, () => {
      const host = new FakeHostContext({ cwd: fakeHome, mode: "tui", sessionId: "home-rt" });
      const runtime = WorkspaceMemoryRuntime.create({
        storageRoot: sandbox.storageRoot,
        cwd: fakeHome,
        host,
        confirmation: new FakeConfirmation(host),
      });
      assert.equal(runtime.available, true);
      assert.deepEqual(runtime.degradedReasons, []);
      assert.equal(runtime.resolved, null);
      assert.equal(runtime.noWorkspace?.reason, "home-directory");
      assert.equal(runtime.writesBlocked, false);
      assert.equal(runtime.needsRebind, false);
      assert.equal(runtime.agentName(), "(master-only)");
      const snapshot = runtime.statusSnapshot();
      assert.equal(
        `Agent: ${snapshot.agentName} · memory ${snapshot.layers} · rev ${snapshot.revision} · ${snapshot.health}`,
        MASTER_ONLY_FOOTER,
      );
      // 层快照：workspace 空且无错误（不落 memory unavailable）。
      const layers = runtime.loadLayers();
      assert.equal(layers.workspace, null);
      assert.equal(layers.workspaceError, null);
      assert.ok(layers.master);
    });
  });

  it("工作区级动作（initialize）在 master-only 下返回明确错误而非崩溃；doctor 报告禁止根条目", async () => {
    const sandbox = makeSandbox("home-actions");
    const fakeHome = path.join(sandbox.root, "fake-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    new MasterStore(sandbox.storageRoot).ensureMaster();
    // 预置 stale 家目录条目（doctor 必须提示、绝不删除）。
    const legacy = new RegistryStore(sandbox.storageRoot, {
      env: { ...createFsResolverEnv(), homedir: () => path.join(sandbox.root, "elsewhere") },
    });
    const stale = resolveWorkspaceOrThrow(legacy, fakeHome);

    // 同步段（runtime 构建、doctor 的 homedir 探测）在 HOME 窗口内完成；
    // executeAction 的守卫只依赖 runtime.noWorkspace，异步段无需 HOME。
    const { runtime, report } = withHome(fakeHome, () => {
      const host = new FakeHostContext({ cwd: fakeHome, mode: "tui", sessionId: "home-act" });
      const rt = WorkspaceMemoryRuntime.create({
        storageRoot: sandbox.storageRoot,
        cwd: fakeHome,
        host,
        confirmation: new FakeConfirmation(host),
      });
      return { runtime: rt, report: buildDoctorReport(rt, { hostName: "Pi", hostVersion: "test" }) };
    });
    const deps: ActionDeps = {
      getRuntime: () => runtime,
      queue: withSharedFileMutationQueue,
      buildCollabHandles: (rt) => buildCollab(rt, new FakeAgentExecutor()),
      hostInfo: { hostName: "Pi", hostVersion: "test" },
      env: { PATH_MEMORY_ROOT: sandbox.storageRoot },
    };
    await assert.rejects(
      executeAction({ action: "initialize" } as MemoryActionParams, deps),
      /master-only 模式（cwd 为禁止根/,
    );
    assert.match(report, /无工作区：master-only，禁止根=home-directory/);
    assert.match(report, /禁止根注册条目（resolver 已跳过，不再生效）/);
    assert.ok(report.includes(legacy.load().workspaces[stale.workspaceId]!.canonicalPath));
    assert.match(report, /Agent: \(master-only\) · master-only\(no-workspace\) · rev 0/);
    // doctor 只提示不删除：stale 条目仍在。
    assert.ok(new RegistryStore(sandbox.storageRoot).load().workspaces[stale.workspaceId]);
  });
});
