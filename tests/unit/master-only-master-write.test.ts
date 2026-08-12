/**
 * master-only（no-workspace，§7.1 规则 2）下 master 层写路径回归测试。
 *
 * 修复目标（High finding）：禁止根会话 writesBlocked=false 且 §6.6.1 规定
 * master 引导仍注入，但工具面 write/propose/promote/forget 在分辨 layer 前
 * 一律 assertWorkspaceBound → master 层曾无任何可用写路径（被过度抑制成
 * master-read-only）。修复后：
 * - governance：master 目标 proposal 在无发起 workspace 时锚定
 *   MASTER_SCOPE_ID（保留哨兵 UUID，Registry 永不为其建条目）；
 * - 工具面：layer=master 免除 workspace 绑定；promote 在 master-only 会话
 *   以同锚列出／应用 master 提案；
 * - 隔离不放宽：workspace／daily 层动作在 master-only 下仍以明确
 *   master-only 错误拒绝，Registry 保持零注册。
 *
 * 沙箱铁律：mkdtemp 沙箱＋HOME=<fake home> 窗口注入，绝不触真实
 * ~/.pi/agent、~/.claude 与任何真实记忆路径。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MASTER_SCOPE_ID } from "../../src/core/domain/ids.js";
import { MasterStore } from "../../src/core/services/master-store.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { WorkspaceMemoryRuntime } from "../../src/adapters/shared/runtime.js";
import { buildCollab } from "../../src/adapters/shared/collab-wiring.js";
import { withSharedFileMutationQueue } from "../../src/adapters/shared/file-mutation-queue.js";
import { executeAction, ToolError } from "../../src/adapters/shared/memory-actions.js";
import type { ActionDeps, MemoryActionParams } from "../../src/adapters/shared/memory-actions.js";
import { makeGovernanceHarness } from "./governance-harness.js";
import { FakeAgentExecutor, FakeConfirmation, FakeHostContext } from "./fake-host-adapter.js";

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

describe("governance：master 目标在 workspaceId=null 时锚定 MASTER_SCOPE_ID", () => {
  it("write(master, model-autonomous, workspaceId=null) → proposal-created，锚在 MASTER_SCOPE_ID", async () => {
    const h = makeGovernanceHarness();
    try {
      const result = await h.governance.write({
        target: { layer: "master", file: "USER.md" },
        workspaceId: null,
        content: "- 用户偏好：简洁回复\n",
        baseRevision: h.master.load().ok ? 1 : 0,
        intent: { kind: "model-autonomous", reason: "learned user preference" },
        mutation: "append",
        reason: "learned user preference",
        actor: "model",
      });
      assert.equal(result.ok, true, result.error ?? "");
      assert.equal(result.outcome, "proposal-created");
      assert.ok(result.proposalId);
      const anchored = h.proposals.list(MASTER_SCOPE_ID, { status: "pending" });
      assert.equal(anchored.length, 1);
      assert.equal(anchored[0]!.proposalId, result.proposalId);
      assert.equal(anchored[0]!.change.targetLayer, "master");
    } finally {
      h.cleanup();
    }
  });

  it("write(master, explicit-user-request, workspaceId=null) → 确认后直写成功", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const load = h.master.load();
      assert.ok(load.ok);
      const baseRevision = load.ok ? load.value.manifest.revision : 0;
      const result = await h.governance.write({
        target: { layer: "master", file: "USER.md" },
        workspaceId: null,
        content: `${load.ok ? load.value.user.content : ""}\n- 称呼：Aezi\n`,
        baseRevision,
        intent: { kind: "explicit-user-request", reason: "user shared their name" },
        mutation: "overwrite",
        reason: "user shared their name",
        actor: "user",
      });
      assert.equal(result.ok, true, result.error ?? "");
      assert.equal(result.outcome, "written");
      const after = h.master.load();
      assert.ok(after.ok && after.value.user.content.includes("称呼：Aezi"));
    } finally {
      h.cleanup();
    }
  });

  it("applyProposal(MASTER_SCOPE_ID, id)：master-only 锚下的提案可经确认应用到 master", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const created = await h.governance.write({
        target: { layer: "master", file: "MEMORY.md" },
        workspaceId: null,
        content: "- 长期事实：用户在 Singapore 时区工作\n",
        baseRevision: (() => {
          const load = h.master.load();
          return load.ok ? load.value.manifest.revision : 0;
        })(),
        intent: { kind: "model-autonomous", reason: "observed fact" },
        mutation: "overwrite",
        reason: "observed fact",
        actor: "model",
      });
      assert.equal(created.outcome, "proposal-created");
      const applied = await h.governance.applyProposal(MASTER_SCOPE_ID, created.proposalId!);
      assert.equal(applied.ok, true, applied.error ?? "");
      assert.equal(applied.outcome, "written");
      const after = h.master.load();
      assert.ok(after.ok && after.value.memory.content.includes("Singapore 时区"));
      assert.equal(h.proposals.list(MASTER_SCOPE_ID, { status: "pending" }).length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("propose/forgetMaster(workspaceId=null) 落 MASTER_SCOPE_ID；workspace 目标仍拒绝 null", async () => {
    const h = makeGovernanceHarness();
    try {
      const proposed = await h.governance.propose({
        workspaceId: null,
        kind: "promote",
        targetLayer: "master",
        targetFile: "USER.md",
        baseRevision: 1,
        proposedContent: "- 偏好：中文交流\n",
        title: "user language preference",
        reason: "observed in session",
        source: "model",
        evidenceStatus: "unverified",
        confidence: 0.6,
      });
      assert.equal(proposed.outcome, "proposal-created");
      const forget = await h.governance.forgetMaster({
        workspaceId: null,
        fileName: "MEMORY.md",
        newContent: "",
        baseRevision: 1,
        reason: "user requested forget",
      });
      assert.equal(forget.outcome, "proposal-created");
      assert.equal(h.proposals.list(MASTER_SCOPE_ID, { status: "pending" }).length, 2);

      // 隔离不放宽：workspace 目标绝不接受 null 锚。
      const denied = await h.governance.propose({
        workspaceId: null,
        kind: "write",
        targetLayer: "workspace",
        targetFile: "MEMORY.md",
        baseRevision: 0,
        proposedContent: "x",
        title: "t",
        reason: "r",
        source: "model",
        evidenceStatus: "unverified",
        confidence: 0.5,
      });
      assert.equal(denied.ok, false);
      assert.match(denied.error ?? "", /invalid workspace id/);
      const deniedWrite = await h.governance.write({
        target: { layer: "workspace", file: "MEMORY.md" },
        workspaceId: null,
        content: "x",
        baseRevision: 0,
        intent: { kind: "explicit-user-request", reason: "r" },
        mutation: "append",
        reason: "r",
        actor: "user",
      });
      assert.equal(deniedWrite.ok, false);
      assert.match(deniedWrite.error ?? "", /invalid workspace id/);
    } finally {
      h.cleanup();
    }
  });
});

describe("工具面：master-only（HOME 根）会话的 master 写路径全链路", () => {
  interface MasterOnlyFixture {
    readonly root: string;
    readonly storageRoot: string;
    readonly fakeHome: string;
    readonly runtime: WorkspaceMemoryRuntime;
    readonly deps: ActionDeps;
    cleanup(): void;
  }

  function makeMasterOnlyFixture(): MasterOnlyFixture {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-master-only-"));
    const storageRoot = path.join(root, "storage");
    const fakeHome = path.join(root, "fake-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    new MasterStore(storageRoot).ensureMaster();
    const runtime = withHome(fakeHome, () => {
      const host = new FakeHostContext({ cwd: fakeHome, mode: "tui", sessionId: "master-only" });
      return WorkspaceMemoryRuntime.create({
        storageRoot,
        cwd: fakeHome,
        host,
        confirmation: new FakeConfirmation(host),
      });
    });
    assert.equal(runtime.noWorkspace?.reason, "home-directory");
    assert.equal(runtime.writesBlocked, false);
    const deps: ActionDeps = {
      getRuntime: () => runtime,
      queue: withSharedFileMutationQueue,
      buildCollabHandles: (rt) => buildCollab(rt, new FakeAgentExecutor()),
      hostInfo: { hostName: "Pi", hostVersion: "test" },
      env: { PATH_MEMORY_ROOT: storageRoot },
    };
    return {
      root,
      storageRoot,
      fakeHome,
      runtime,
      deps,
      cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
  }

  it("write(master)：模型自主 → proposal-created；promote 同锚列出并应用；explicit → 直写", async () => {
    const f = makeMasterOnlyFixture();
    try {
      // 模型自主（lastUserPrompt 为空）→ proposal-only，锚定 MASTER_SCOPE_ID。
      const proposal = await executeAction(
        {
          action: "write",
          layer: "master",
          file: "USER.md",
          content: "- 用户自称：Aezi\n",
          reason: "user introduced themselves",
        } as MemoryActionParams,
        f.deps,
      );
      assert.equal(proposal.outcome, "proposal-created");
      assert.ok(proposal.fileOrRecordId);

      // promote 无 id：master-only 会话以 MASTER_SCOPE_ID 同锚列出待审提案。
      const listed = await executeAction({ action: "promote" } as MemoryActionParams, f.deps);
      assert.equal(listed.outcome, "pending-proposals");
      const proposals = (listed.data as { proposals: Array<{ proposalId: string }> }).proposals;
      assert.ok(proposals.some((p) => p.proposalId === proposal.fileOrRecordId));

      // promote 带 id：diff＋确认（FakeConfirmation tui 默认 approve）→ 应用。
      const applied = await executeAction(
        { action: "promote", proposalId: proposal.fileOrRecordId! } as MemoryActionParams,
        f.deps,
      );
      assert.equal(applied.outcome, "written");
      assert.ok(f.runtime.loadLayers().master!.user.content.includes("用户自称：Aezi"));

      // 明确持久化意图 → explicit-user-request → write-master 确认后直写。
      f.runtime.lastUserPrompt = "记住我偏好中文交流";
      const written = await executeAction(
        {
          action: "write",
          layer: "master",
          file: "USER.md",
          content: "- 偏好：中文交流\n",
          reason: "user asked to remember preference",
        } as MemoryActionParams,
        f.deps,
      );
      assert.equal(written.outcome, "written");
      assert.ok(f.runtime.loadLayers().master!.user.content.includes("偏好：中文交流"));
    } finally {
      f.cleanup();
    }
  });

  it("propose/forget(master) 可用；workspace／daily 层照旧 master-only 拒绝；零注册", async () => {
    const f = makeMasterOnlyFixture();
    try {
      const proposed = await executeAction(
        {
          action: "propose",
          layer: "master",
          file: "MEMORY.md",
          content: "- 观察：用户常在深夜工作\n",
          reason: "observed pattern",
        } as MemoryActionParams,
        f.deps,
      );
      assert.equal(proposed.outcome, "proposal-created");

      const forget = await executeAction(
        {
          action: "forget",
          layer: "master",
          file: "MEMORY.md",
          content: "# Master Memory\n",
          reason: "user requested forget",
        } as MemoryActionParams,
        f.deps,
      );
      assert.equal(forget.outcome, "proposal-created");

      // 隔离断言（不放宽）：workspace／daily 层在 master-only 下仍明确拒绝。
      for (const params of [
        { action: "write", layer: "workspace", file: "MEMORY.md", content: "x", reason: "r" },
        { action: "write", layer: "daily", content: "x", reason: "r" },
        { action: "propose", layer: "workspace", file: "MEMORY.md", content: "x", reason: "r" },
        { action: "forget", layer: "workspace", file: "MEMORY.md", content: "x", reason: "r" },
        { action: "initialize" },
      ] as MemoryActionParams[]) {
        await assert.rejects(
          executeAction(params, f.deps),
          (error: unknown) =>
            error instanceof ToolError && /master-only 模式（cwd 为禁止根/.test(error.envelope.error ?? ""),
          `${params.action}(${params.layer ?? "-"}) 必须以 master-only 错误拒绝`,
        );
      }

      // 零注册：master 写路径不产生任何 Registry 条目（哨兵不入册）。
      const registry = new RegistryStore(f.storageRoot);
      assert.equal(fs.existsSync(registry.layout.workspacesJsonPath), false);
    } finally {
      f.cleanup();
    }
  });
});
