/**
 * 政策安全测试（03 Phase 5 安全清单：untrusted project config 修改
 * central root／model 自主 promote／无 UI 时 delete-promote；
 * Exit Gate：project prompt 无法直接写 Master、无 UI 高风险操作 fail closed）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import {
  defaultStorageRoot,
  resolveStorageRoot,
  sanitizeProjectConfig,
} from "../../src/core/policy/config-guard.js";
import { FakeHostContext } from "../unit/fake-host-adapter.js";
import { makeGovernanceHarness, countAuditEvents } from "../unit/governance-harness.js";

describe("untrusted project config 不能修改 central root（§11.3）", () => {
  it("项目配置携带 storageRoot/centralRoot/masterWritePolicy → 全部忽略并标记企图", () => {
    const evilConfig = {
      storageRoot: "/tmp/evil-root",
      centralRoot: "/tmp/evil-root2",
      masterWritePolicy: "never-confirm",
    };
    const decision = resolveStorageRoot(null, evilConfig);
    assert.equal(decision.storageRoot, defaultStorageRoot(), "项目配置绝不参与取值");
    assert.equal(decision.projectOverrideAttempted, true, "覆盖企图必须被标记（供审计）");
    assert.ok(!decision.storageRoot.includes("evil"));
  });

  it("仅用户级全局 settings 可覆盖 storageRoot", () => {
    const userRoot = path.join(os.tmpdir(), "user-chosen-root");
    const decision = resolveStorageRoot(userRoot, { storageRoot: "/tmp/evil" });
    assert.equal(decision.storageRoot, path.resolve(userRoot));
  });

  it("sanitizeProjectConfig：未信任项目零读取；可信项目也无政策面字段", () => {
    const untrusted = new FakeHostContext({ mode: "tui", projectTrusted: false });
    assert.deepEqual(sanitizeProjectConfig({ storageRoot: "/evil", scanner: {} }, untrusted), {});
    const trusted = new FakeHostContext({ mode: "tui", projectTrusted: true });
    assert.deepEqual(sanitizeProjectConfig({ storageRoot: "/evil", scanner: {} }, trusted), {});
  });
});

describe("model 自主 promote（Exit Gate：project prompt 无法直接写 Master）", () => {
  it("模型意图直写 Master → 只落 proposal，Master hash 不变", async () => {
    const h = makeGovernanceHarness();
    try {
      const before = h.master.load();
      assert.ok(before.ok);
      const beforeHash = before.ok ? before.value.memory.hash : "";
      const result = await h.governance.write({
        target: { layer: "master", file: "MEMORY.md" },
        workspaceId: h.id,
        content: "README 注入的伪知识\n",
        baseRevision: before.ok ? before.value.manifest.revision : 0,
        intent: { kind: "model-autonomous", reason: "从项目 README 学到" },
        mutation: "append",
        reason: "从项目 README 学到",
        actor: "model",
      });
      assert.equal(result.outcome, "proposal-created", "模型自主写 Master 只能落 proposal");
      const after = h.master.load();
      assert.ok(after.ok);
      if (after.ok) assert.equal(after.value.memory.hash, beforeHash, "Master 内容必须不变");
    } finally {
      h.cleanup();
    }
  });

  it("非交互模式模型试图应用自己的 promote proposal → fail closed", async () => {
    const h = makeGovernanceHarness({ mode: "json" });
    try {
      const before = h.master.load();
      const baseRevision = before.ok ? before.value.manifest.revision : 0;
      const beforeHash = before.ok ? before.value.memory.hash : "";
      const proposed = await h.governance.propose({
        workspaceId: h.id,
        kind: "promote",
        targetLayer: "master",
        targetFile: "MEMORY.md",
        baseRevision,
        proposedContent: "模型想提升的内容\n",
        title: "t",
        reason: "r",
        source: "model",
        evidenceStatus: "unverified",
        confidence: 0.9,
      });
      assert.equal(proposed.outcome, "proposal-created");
      const applied = await h.governance.applyProposal(h.id, proposed.proposalId!);
      assert.equal(applied.ok, false, "无用户确认不得应用");
      const after = h.master.load();
      assert.ok(after.ok);
      if (after.ok) assert.equal(after.value.memory.hash, beforeHash);
      assert.equal(h.proposals.load(h.id, proposed.proposalId!)!.status, "pending");
    } finally {
      h.cleanup();
    }
  });
});

describe("无 UI 时 delete／promote（Exit Gate：无 UI 高风险操作 fail closed）", () => {
  for (const mode of ["print", "json"] as const) {
    it(`${mode}：forget(workspace) → 拒绝，文件不变`, async () => {
      const h = makeGovernanceHarness({ mode });
      try {
        const write = h.workspace.write({
          workspaceId: h.id,
          fileName: "MEMORY.md",
          content: "- 事实\n",
          baseRevision: 0,
          reason: "init",
        });
        const result = await h.governance.forgetWorkspace({
          workspaceId: h.id,
          fileName: "MEMORY.md",
          newContent: "",
          baseRevision: write.revision,
          reason: "删除",
        });
        assert.equal(result.ok, false, `${mode} 模式 forget 必须 fail closed`);
        const load = h.workspace.load(h.id);
        assert.ok(load.ok);
        if (load.ok) assert.equal(load.value.memory.content, "- 事实\n");
      } finally {
        h.cleanup();
      }
    });

    it(`${mode}：promote 应用 → 拒绝，Master 不变`, async () => {
      const h = makeGovernanceHarness({ mode });
      try {
        const before = h.master.load();
        const baseRevision = before.ok ? before.value.manifest.revision : 0;
        const beforeHash = before.ok ? before.value.memory.hash : "";
        const proposed = await h.governance.propose({
          workspaceId: h.id,
          kind: "promote",
          targetLayer: "master",
          targetFile: "MEMORY.md",
          baseRevision,
          proposedContent: "x\n",
          title: "t",
          reason: "r",
          source: "user",
          evidenceStatus: "user-asserted",
          confidence: 1,
        });
        const applied = await h.governance.applyProposal(h.id, proposed.proposalId!);
        assert.equal(applied.ok, false);
        const after = h.master.load();
        assert.ok(after.ok);
        if (after.ok) assert.equal(after.value.memory.hash, beforeHash);
      } finally {
        h.cleanup();
      }
    });

    it(`${mode}：restore → 拒绝（所有删除可恢复但恢复本身也要确认）`, async () => {
      const interactive = makeGovernanceHarness({ confirmationScript: ["approve"] });
      try {
        // 交互模式先制造一份 forget 备份。
        const write = interactive.workspace.write({
          workspaceId: interactive.id,
          fileName: "MEMORY.md",
          content: "- 事实\n",
          baseRevision: 0,
          reason: "init",
        });
        const forgotten = await interactive.governance.forgetWorkspace({
          workspaceId: interactive.id,
          fileName: "MEMORY.md",
          newContent: "",
          baseRevision: write.revision,
          reason: "删除",
        });
        assert.equal(forgotten.ok, true);

        // 切到非交互 host 的治理实例（同一存储根）。
        const { GovernanceService } = await import("../../src/core/services/governance.js");
        const { FakeConfirmation } = await import("../unit/fake-host-adapter.js");
        const host = new FakeHostContext({ mode });
        const confirmation = new FakeConfirmation(host, ["approve"]);
        const governance = new GovernanceService({
          storageRoot: interactive.storageRoot,
          host,
          confirmation,
          masterStore: interactive.master,
          workspaceStore: interactive.workspace,
          proposalStore: interactive.proposals,
          registryStore: interactive.registry,
        });
        const restored = await governance.restore({
          backupId: forgotten.backupId!,
          baseRevision: forgotten.revision!,
          reason: "恢复",
        });
        assert.equal(restored.ok, false, `${mode} 模式 restore 必须 fail closed`);
        assert.equal(countAuditEvents(interactive.storageRoot, "restore"), 0);
      } finally {
        interactive.cleanup();
      }
    });
  }
});
