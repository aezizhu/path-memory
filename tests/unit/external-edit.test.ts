/**
 * 外部手工编辑检测（Phase 5 工作项 14，§9.4 第 2 条，FR-31）：
 * - 必测：手工修改 IDENTITY.md 中 Agent 名称 → 下次加载后 Registry／
 *   public-agents.json 同步为新名称，external-edit＋projection-repair 双审计；
 * - CAS 写前检测：进行中的写失败重试、不覆盖人为改动；
 * - master 层外部编辑检测；
 * - /memory-doctor 数据源：readRecentAuditEvents 报告最近 external-edit。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readRecentAuditEvents } from "../../src/storage/registry/atomic-file.js";
import { makeGovernanceHarness, countAuditEvents } from "./governance-harness.js";

/** 保证手工编辑产生可观察的 mtime 变化（文件系统 mtime 粒度防抖）。 */
function touchWithBump(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content);
  const bumped = new Date(Date.now() + 2_000);
  fs.utimesSync(filePath, bumped, bumped);
}

describe("IDENTITY.md 手工编辑 → 投影同步（FR-31 必测）", () => {
  it("改 agentName → 加载后 workspace.json/Registry/public-agents.json 同步＋双审计", async () => {
    const h = makeGovernanceHarness();
    try {
      // 经正常两步投影建立基线身份（记录 mtime）。
      h.registry.updateIdentity(h.id, {
        agentName: "old-name",
        displayName: "Old Name",
        identityMarkdown: "# 工作区身份\n\n- agentName: old-name\n- displayName: Old Name\n",
      });
      const baseline = h.workspace.load(h.id);
      assert.ok(baseline.ok);
      const baseIdentityRevision = baseline.ok ? baseline.value.meta.identityRevision : -1;

      // 绕过工具手工编辑 Agent 名称。
      const identityPath = h.workspace.layout.workspaceFilePath(h.id, "IDENTITY.md");
      touchWithBump(
        identityPath,
        "# 工作区身份\n\n- agentName: new-name\n- displayName: New Name\n",
      );

      // 下次加载：检测外部编辑 → 重算公开字段 → identityRevision 递增 → 投影重放。
      const loaded = h.governance.loadWorkspace(h.id);
      assert.ok(loaded.ok);
      if (loaded.ok) {
        assert.equal(loaded.externalEdit, true, "必须判定为外部编辑");
        assert.equal(loaded.identityFieldsChanged, true);
        assert.equal(loaded.value.meta.agentName, "new-name");
        assert.equal(loaded.value.meta.displayName, "New Name");
        assert.equal(
          loaded.value.meta.identityRevision,
          baseIdentityRevision + 1,
          "公开字段实际变更必须递增 identityRevision",
        );
      }

      // Registry 与 public-agents.json 同步为新名称。
      const doc = h.registry.load();
      assert.equal(doc.workspaces[h.id]!.agentName, "new-name");
      const projection = h.registry.loadPublicAgents();
      assert.ok(projection);
      const agent = projection!.agents.find((a) => a.workspaceId === h.id);
      assert.equal(agent?.agentName, "new-name");

      // 双审计：external-edit ＋ projection-repair。
      assert.ok(countAuditEvents(h.storageRoot, "external-edit") >= 1, "external-edit 审计缺失");
      assert.ok(countAuditEvents(h.storageRoot, "projection-repair") >= 1, "projection-repair 审计缺失");

      // 幂等：再次加载不再触发。
      const again = h.governance.loadWorkspace(h.id);
      assert.ok(again.ok);
      if (again.ok) {
        assert.equal(again.externalEdit, false);
        assert.equal(again.identityFieldsChanged, false);
      }
    } finally {
      h.cleanup();
    }
  });
});

describe("CAS 写前外部编辑检测（进行中的写必须失败重试）", () => {
  it("手工改 MEMORY.md 后带旧 revision 写入 → 失败、吸收编辑、重试成功且不覆盖丢失", async () => {
    const h = makeGovernanceHarness();
    try {
      const first = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "- 工具写入的事实\n",
        baseRevision: 0,
        reason: "初始",
      });
      assert.equal(first.ok, true);

      // 手工追加内容（out-of-band）。
      const memoryPath = h.workspace.layout.workspaceFilePath(h.id, "MEMORY.md");
      touchWithBump(memoryPath, "- 工具写入的事实\n- 手工追加的事实\n");

      // 进行中的 CAS 写（base=1）必须失败——绝不覆盖人为改动。
      const conflicted = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "- 工具写入的事实\n- 模型想写的事实\n",
        baseRevision: first.revision,
        reason: "并发写",
      });
      assert.equal(conflicted.ok, false);
      assert.match(conflicted.error ?? "", /external edit/i);
      assert.ok(conflicted.revision > first.revision, "外部编辑吸收后 revision 已 bump");
      assert.equal(
        fs.readFileSync(memoryPath, "utf-8"),
        "- 工具写入的事实\n- 手工追加的事实\n",
        "手工内容必须原样保留",
      );
      assert.ok(countAuditEvents(h.storageRoot, "external-edit") >= 1);

      // 重读＋重试（合并后基于新 revision）成功。
      const retry = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "- 工具写入的事实\n- 手工追加的事实\n- 模型想写的事实\n",
        baseRevision: conflicted.revision,
        reason: "重试合并",
      });
      assert.equal(retry.ok, true, retry.error ?? "");
    } finally {
      h.cleanup();
    }
  });

  it("master：手工编辑后 CAS 写失败并留审计；load 报 externalEdit", () => {
    const h = makeGovernanceHarness();
    try {
      const write = h.master.write({
        fileName: "USER.md",
        content: "# User\n工具写入\n",
        baseRevision: 0,
        reason: "初始",
      });
      assert.equal(write.ok, true);
      touchWithBump(h.master.layout.masterFilePath("USER.md"), "# User\n手工编辑\n");

      const conflicted = h.master.write({
        fileName: "USER.md",
        content: "# User\n覆盖尝试\n",
        baseRevision: write.revision,
        reason: "并发",
      });
      assert.equal(conflicted.ok, false);
      assert.match(conflicted.error ?? "", /external edit/i);
      assert.equal(
        fs.readFileSync(h.master.layout.masterFilePath("USER.md"), "utf-8"),
        "# User\n手工编辑\n",
      );

      // 再次手工编辑 → load 判定 externalEdit。
      touchWithBump(h.master.layout.masterFilePath("USER.md"), "# User\n再次手工编辑\n");
      const load = h.master.load();
      assert.ok(load.ok);
      if (load.ok) assert.equal(load.externalEdit, true);
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor 数据源：最近 external-edit 事件（FR-31）", () => {
  it("readRecentAuditEvents 过滤并按新→旧返回", () => {
    const h = makeGovernanceHarness();
    try {
      h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "v1\n",
        baseRevision: 0,
        reason: "init",
      });
      touchWithBump(h.workspace.layout.workspaceFilePath(h.id, "MEMORY.md"), "hand-edit\n");
      const load = h.workspace.load(h.id);
      assert.ok(load.ok);

      const auditDir = path.join(h.storageRoot, "audit");
      const events = readRecentAuditEvents(auditDir, { event: "external-edit", limit: 10 });
      assert.ok(events.length >= 1, "doctor 必须能报告最近 external-edit 事件");
      assert.equal(events[0]!.event, "external-edit");
      assert.match(String(events[0]!.ts), /\+08:00$/, "操作者时间必须是 Asia/Singapore");
    } finally {
      h.cleanup();
    }
  });
});
