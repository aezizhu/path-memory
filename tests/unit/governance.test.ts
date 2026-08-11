/**
 * GovernanceService 单测（Phase 5 工作项 3／4／5／6／11／13）：
 * - Master promote：diff＋confirm 后写入；拒绝即零写入；
 * - forget(workspace)：确认＋备份；restore 恢复 hash 与删除前一致（AC-20）；
 * - forget(master)：仅生成 proposal（AC-21，非交互 Master hash 不变）；
 * - 模型自主学习只落 proposal；
 * - export：canonicalize＋确认＋禁写业务项目目录；
 * - 来源/confidence/evidenceStatus 贯穿 proposal。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "../../src/storage/registry/atomic-file.js";
import { makeGovernanceHarness, countAuditEvents } from "./governance-harness.js";

describe("模型自动学习只落 proposal（工作项 3）", () => {
  it("model-autonomous 写 workspace MEMORY → proposal-created，长期文件零变化", async () => {
    const h = makeGovernanceHarness();
    try {
      const before = fs.readFileSync(h.workspace.layout.workspaceFilePath(h.id, "MEMORY.md"), "utf-8");
      const result = await h.governance.write({
        target: { layer: "workspace", file: "MEMORY.md" },
        workspaceId: h.id,
        content: "自动学到的事实\n",
        baseRevision: 0,
        intent: { kind: "model-autonomous", reason: "对话中学到" },
        mutation: "append",
        reason: "对话中学到",
        actor: "model",
      });
      assert.equal(result.ok, true);
      assert.equal(result.outcome, "proposal-created");
      assert.ok(result.proposalId);
      const after = fs.readFileSync(h.workspace.layout.workspaceFilePath(h.id, "MEMORY.md"), "utf-8");
      assert.equal(after, before, "长期文件不得被模型自主写入");
      const proposal = h.proposals.load(h.id, result.proposalId!);
      assert.ok(proposal);
      assert.equal(proposal!.source, "model");
      assert.equal(proposal!.evidenceStatus, "unverified");
      assert.equal(proposal!.status, "pending");
    } finally {
      h.cleanup();
    }
  });
});

describe("Master promote：diff＋confirm（工作项 4）", () => {
  it("批准 → 写入 master、proposal 终态 approved、confirm 请求携带 diff", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const masterLoad = h.master.load();
      assert.ok(masterLoad.ok);
      const baseRevision = masterLoad.ok ? masterLoad.value.manifest.revision : 0;
      const proposed = await h.governance.propose({
        workspaceId: h.id,
        kind: "promote",
        targetLayer: "master",
        targetFile: "MEMORY.md",
        baseRevision,
        proposedContent: "# Master Long-term Memory\n\n统一部署经 systemd-run。\n",
        title: "提升部署经验",
        reason: "跨项目通用",
        source: "user",
        evidenceStatus: "user-asserted",
        confidence: 1,
      });
      assert.equal(proposed.outcome, "proposal-created");

      const applied = await h.governance.applyProposal(h.id, proposed.proposalId!);
      assert.equal(applied.ok, true, applied.error ?? "");
      assert.equal(applied.outcome, "written");
      assert.ok(applied.backupId, "promote 覆盖 master 必须先备份（§9.3）");

      const request = h.confirmation.requests.find((r) => r.action === "promote");
      assert.ok(request, "必须发起 promote 确认");
      assert.ok(request!.diff && request!.diff.includes("+ 统一部署经 systemd-run。"), "确认必须携带 diff");

      const after = h.master.load();
      assert.ok(after.ok);
      if (after.ok) assert.match(after.value.memory.content, /systemd-run/);
      assert.equal(h.proposals.load(h.id, proposed.proposalId!)!.status, "approved");
      assert.equal(countAuditEvents(h.storageRoot, "promote-applied"), 1);
    } finally {
      h.cleanup();
    }
  });

  it("用户拒绝 → 零写入、proposal 保持 pending", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["deny"] });
    try {
      const before = h.master.load();
      assert.ok(before.ok);
      const baseRevision = before.ok ? before.value.manifest.revision : 0;
      const proposed = await h.governance.propose({
        workspaceId: h.id,
        kind: "promote",
        targetLayer: "master",
        targetFile: "MEMORY.md",
        baseRevision,
        proposedContent: "不该出现的内容\n",
        title: "t",
        reason: "r",
        source: "model",
        evidenceStatus: "unverified",
        confidence: 0.4,
      });
      const applied = await h.governance.applyProposal(h.id, proposed.proposalId!);
      assert.equal(applied.ok, false);
      assert.equal(applied.outcome, "denied");
      const after = h.master.load();
      assert.ok(after.ok);
      if (after.ok && before.ok) {
        assert.equal(after.value.memory.hash, before.value.memory.hash, "拒绝后 master 内容不变");
      }
      assert.equal(h.proposals.load(h.id, proposed.proposalId!)!.status, "pending");
    } finally {
      h.cleanup();
    }
  });
});

describe("forget(workspace)＋restore（工作项 5／13，AC-20）", () => {
  it("forget 确认＋备份；restore 恢复内容 hash 与删除前一致；双审计", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve", "approve", "approve"] });
    try {
      // 先写入一条长期事实（用户明确意图，append 免确认）。
      const original = "# Memory\n\n- 重要事实 A\n- 重要事实 B\n";
      const write = await h.governance.write({
        target: { layer: "workspace", file: "MEMORY.md" },
        workspaceId: h.id,
        content: original,
        baseRevision: 0,
        intent: { kind: "explicit-user-request", reason: "用户要求记住" },
        mutation: "append",
        reason: "用户要求记住",
        actor: "user",
      });
      assert.equal(write.ok, true, write.error ?? "");
      const originalHash = sha256Hex(original);

      // forget：删除事实 B。
      const forgotten = await h.governance.forgetWorkspace({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        newContent: "# Memory\n\n- 重要事实 A\n",
        baseRevision: write.revision!,
        reason: "事实 B 已过时",
      });
      assert.equal(forgotten.ok, true, forgotten.error ?? "");
      assert.ok(forgotten.backupId, "forget 必须留备份");
      assert.equal(countAuditEvents(h.storageRoot, "forget-workspace"), 1);

      // 备份内容与删除前一致。
      const backup = h.governance.backups.read(forgotten.backupId!);
      assert.ok(backup);
      assert.equal(backup!.hash, originalHash, "备份 hash＝删除前内容 hash");

      // restore：从备份恢复（携带 base revision 的普通写入）。
      const restored = await h.governance.restore({
        backupId: forgotten.backupId!,
        baseRevision: forgotten.revision!,
        reason: "恢复事实 B",
      });
      assert.equal(restored.ok, true, restored.error ?? "");
      const after = fs.readFileSync(h.workspace.layout.workspaceFilePath(h.id, "MEMORY.md"), "utf-8");
      assert.equal(sha256Hex(after), originalHash, "AC-20：恢复内容 hash 与删除前一致");
      assert.equal(countAuditEvents(h.storageRoot, "restore"), 1, "恢复必须有审计记录");
    } finally {
      h.cleanup();
    }
  });

  it("restore 基于过期 base revision → CAS 拒绝（不静默回滚他人写入）", async () => {
    const h = makeGovernanceHarness();
    try {
      const write = await h.governance.write({
        target: { layer: "workspace", file: "MEMORY.md" },
        workspaceId: h.id,
        content: "v1\n",
        baseRevision: 0,
        intent: { kind: "explicit-user-request", reason: "r" },
        mutation: "append",
        reason: "r",
        actor: "user",
      });
      const forgotten = await h.governance.forgetWorkspace({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        newContent: "",
        baseRevision: write.revision!,
        reason: "删除",
      });
      assert.equal(forgotten.ok, true);
      // 用过期 baseRevision 恢复 → 必须失败。
      const restored = await h.governance.restore({
        backupId: forgotten.backupId!,
        baseRevision: 0,
        reason: "过期恢复",
      });
      assert.equal(restored.ok, false);
      assert.match(restored.error ?? "", /CAS|conflict/i);
    } finally {
      h.cleanup();
    }
  });
});

describe("forget(master)：仅 proposal（工作项 13，AC-21）", () => {
  it("非交互模式 forget(master) → 仅生成 proposal，Master hash 不变", async () => {
    const h = makeGovernanceHarness({ mode: "json" });
    try {
      const before = h.master.load();
      assert.ok(before.ok);
      const baseRevision = before.ok ? before.value.manifest.revision : 0;
      const beforeHash = before.ok ? before.value.memory.hash : "";
      const result = await h.governance.forgetMaster({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        newContent: "",
        baseRevision,
        reason: "清空主记忆",
      });
      assert.equal(result.ok, true);
      assert.equal(result.outcome, "proposal-created", "forget(master) 只生成 proposal");
      const after = h.master.load();
      assert.ok(after.ok);
      if (after.ok) assert.equal(after.value.memory.hash, beforeHash, "AC-21：Master hash 不变");
      const proposal = h.proposals.load(h.id, result.proposalId!);
      assert.equal(proposal!.kind, "forget-master");
      assert.equal(proposal!.status, "pending");
    } finally {
      h.cleanup();
    }
  });

  it("交互模式 forget(master) 同样只生成 proposal；应用须走 diff＋确认", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const before = h.master.load();
      const baseRevision = before.ok ? before.value.manifest.revision : 0;
      const result = await h.governance.forgetMaster({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        newContent: "# Master Long-term Memory\n",
        baseRevision,
        reason: "精简",
      });
      assert.equal(result.outcome, "proposal-created");
      const applied = await h.governance.applyProposal(h.id, result.proposalId!);
      assert.equal(applied.ok, true, applied.error ?? "");
      assert.ok(applied.backupId, "forget(master) 应用必须备份（可恢复）");
      const request = h.confirmation.requests.find((r) => r.action === "delete");
      assert.ok(request?.diff, "forget(master) 应用必须展示 diff");
      assert.equal(countAuditEvents(h.storageRoot, "forget-master-applied"), 1);
    } finally {
      h.cleanup();
    }
  });
});

describe("export（工作项 11）", () => {
  it("合法外部目标：canonicalize＋确认后写出（0600）＋审计", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const target = path.join(h.root, "out", "export.md");
      const result = await h.governance.exportMemory({
        targetPath: target,
        content: "# 导出\n",
        reason: "备份到桌面",
      });
      assert.equal(result.ok, true, result.error ?? "");
      assert.equal(fs.readFileSync(target, "utf-8"), "# 导出\n");
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      assert.equal(countAuditEvents(h.storageRoot, "export"), 1);
    } finally {
      h.cleanup();
    }
  });

  it("目标在业务项目目录（已注册 workspace）→ 拒绝", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const result = await h.governance.exportMemory({
        targetPath: path.join(h.projectDir, "export.md"),
        content: "x",
        reason: "r",
      });
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /禁写|refused/);
    } finally {
      h.cleanup();
    }
  });

  it("目标在中央存储根内 → 拒绝", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const result = await h.governance.exportMemory({
        targetPath: path.join(h.storageRoot, "export.md"),
        content: "x",
        reason: "r",
      });
      assert.equal(result.ok, false);
    } finally {
      h.cleanup();
    }
  });

  it("非交互模式 export → fail closed", async () => {
    const h = makeGovernanceHarness({ mode: "print" });
    try {
      const target = path.join(h.root, "out2", "export.md");
      const result = await h.governance.exportMemory({
        targetPath: target,
        content: "x",
        reason: "r",
      });
      assert.equal(result.ok, false);
      assert.equal(fs.existsSync(target), false, "fail closed：目标文件不得出现");
    } finally {
      h.cleanup();
    }
  });
});
