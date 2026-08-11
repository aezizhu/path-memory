/**
 * Ports contract tests（Phase 2 交付物：核心测试全部经 fake host adapter
 * 构造，无需 Pi ExtensionContext——AC-19 的行为面验证）。
 *
 * ConfirmationPort fail-closed 的完整"四模式 × 高危操作"矩阵在 Phase 5
 * 落地；此处先固化契约基线：非交互三模式绝不 approved。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createFakeHost } from "../fake-host-adapter.js";
import { asWorkspaceId } from "../../../src/core/domain/index.js";
import type { HostMode } from "../../../src/core/ports/index.js";
import type { ConfirmableAction } from "../../../src/core/ports/confirmation-port.js";

const WS_A = asWorkspaceId("3f2b8c1e-9d4a-4f6b-8a2c-1e5d7f9b3a6c")!;

describe("HostContextPort", () => {
  it("only tui mode has UI", () => {
    for (const mode of ["tui", "print", "json", "handoff-child"] as HostMode[]) {
      const host = createFakeHost({ mode });
      assert.equal(host.context.hasUI, mode === "tui");
      assert.equal(host.context.mode, mode);
    }
  });

  it("exposes cwd/env/trust without any Pi types", () => {
    const host = createFakeHost({
      cwd: "/tmp/ws",
      env: { PI_WSM_HANDOFF_ID: "h-1" },
      projectTrusted: false,
    });
    assert.equal(host.context.cwd, "/tmp/ws");
    assert.equal(host.context.getEnv("PI_WSM_HANDOFF_ID"), "h-1");
    assert.equal(host.context.getEnv("MISSING"), undefined);
    assert.equal(host.context.isProjectTrusted(), false);
  });
});

describe("ConfirmationPort fail-closed contract (§6.8)", () => {
  const dangerous: ConfirmableAction[] = [
    "write-master",
    "delete",
    "forget-workspace",
    "restore",
    "export",
    "promote",
    "accept-handoff",
    "grant-handoff-write",
  ];

  it("never approves in non-interactive modes", async () => {
    for (const mode of ["print", "json", "handoff-child"] as HostMode[]) {
      const host = createFakeHost({ mode });
      for (const action of dangerous) {
        const decision = await host.confirmation.confirm({
          action,
          title: "t",
          detail: "d",
          diff: null,
        });
        assert.notEqual(
          decision.outcome,
          "approved",
          `mode=${mode} action=${action} must fail closed`,
        );
      }
    }
  });

  it("non-interactive proposal path returns proposal-created, still never approved", async () => {
    const host = createFakeHost({ mode: "json" });
    host.confirmation.nonInteractiveBehavior = "proposal";
    const decision = await host.confirmation.confirm({
      action: "promote",
      title: "t",
      detail: "d",
      diff: "--- a\n+++ b",
    });
    assert.equal(decision.outcome, "proposal-created");
  });

  it("interactive mode follows the user's scripted answers", async () => {
    const host = createFakeHost({ mode: "tui", confirmationScript: ["deny", "approve"] });
    const first = await host.confirmation.confirm({
      action: "write-master",
      title: "t",
      detail: "d",
      diff: null,
    });
    assert.equal(first.outcome, "denied");
    const second = await host.confirmation.confirm({
      action: "write-master",
      title: "t",
      detail: "d",
      diff: null,
    });
    assert.equal(second.outcome, "approved");
    assert.equal(host.confirmation.requests.length, 2);
  });
});

describe("ContextInjectorPort / StatusPort", () => {
  it("records injected overlays with layer+revision labels", () => {
    const host = createFakeHost();
    host.injector.injectOverlay({
      segments: [
        {
          title: "Master: Protected Principles",
          layer: "master",
          revision: 3,
          content: "...",
          kind: "core",
          untrusted: false,
        },
        {
          title: "Relevant Retrieved Memories",
          layer: "workspace",
          revision: 7,
          content: "...",
          kind: "retrieved",
          untrusted: true,
        },
      ],
      masterRevision: 3,
      workspaceRevision: 7,
    });
    assert.equal(host.injector.injected.length, 1);
    assert.equal(host.injector.injected[0]!.segments[1]!.untrusted, true);
  });

  it("status port captures footer snapshots and notices", () => {
    const host = createFakeHost();
    host.status.updateStatus({
      agentName: "project-api",
      layers: "master+workspace",
      revision: 12,
      health: "healthy",
    });
    host.status.notify("warning", "degraded read");
    assert.deepEqual(host.status.snapshots[0], {
      agentName: "project-api",
      layers: "master+workspace",
      revision: 12,
      health: "healthy",
    });
    assert.equal(host.status.notices[0]!.level, "warning");
  });
});

describe("AgentExecutorPort", () => {
  it("streams scripted events ending with exit", async () => {
    const host = createFakeHost();
    const handle = await host.executor.spawn({
      cwd: "/tmp/target-ws",
      env: { PI_WSM_HANDOFF_ID: "h-1", PI_WSM_HANDOFF_DEPTH: "0" },
      allowedTools: ["read", "grep"],
      instruction: "执行 handoff 任务",
      timeoutMs: 1000,
    });
    const events = [];
    for await (const event of handle.events) events.push(event);
    assert.equal(events.at(-1)!.type, "exit");
    assert.equal(host.executor.spawned.length, 1);
    assert.deepEqual(host.executor.spawned[0]!.allowedTools, ["read", "grep"]);
  });

  it("spawn failure rejects (maps to failed(spawn-error))", async () => {
    const host = createFakeHost();
    host.executor.failSpawn = true;
    await assert.rejects(
      host.executor.spawn({
        cwd: "/tmp",
        env: {},
        allowedTools: [],
        instruction: "x",
        timeoutMs: 1,
      }),
    );
  });
});

describe("MemoryBackendPort CAS + degraded contract (§9.2/§6.6)", () => {
  it("rejects writes with stale base revision", async () => {
    const host = createFakeHost();
    const request = {
      layer: "workspace" as const,
      workspaceId: WS_A,
      targetFile: "MEMORY.md",
      content: "v1",
      baseRevision: 0,
    };
    const first = await host.backend.write(request);
    assert.equal(first.ok, true);
    assert.equal(first.revision, 1);
    assert.equal(first.readBackVerified, true);
    assert.equal(first.durability, "full");

    // 同一 base 再写 → CAS 冲突，返回当前 revision 供重试
    const stale = await host.backend.write(request);
    assert.equal(stale.ok, false);
    assert.equal(stale.revision, 1);
    assert.match(stale.error!, /revision conflict/);

    const retried = await host.backend.write({ ...request, content: "v2", baseRevision: 1 });
    assert.equal(retried.ok, true);
    assert.equal(retried.revision, 2);
  });

  it("read failure surfaces as degraded, never as empty memory", async () => {
    const host = createFakeHost();
    host.backend.degradedError = "disk gone";
    const result = await host.backend.loadMaster();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.degraded, true);
      assert.equal(result.error, "disk gone");
    }
  });

  it("reduced durability is reported, not silently dropped", async () => {
    const host = createFakeHost();
    host.backend.reducedDurability = true;
    const result = await host.backend.write({
      layer: "master",
      workspaceId: null,
      targetFile: "MEMORY.md",
      content: "x",
      baseRevision: 0,
    });
    assert.equal(result.ok, true);
    assert.equal(result.durability, "reduced");
  });
});
