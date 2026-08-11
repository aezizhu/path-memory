/**
 * 故障注入（03 Phase 5 Exit Gate："写入失败绝不返回成功"，NFR-01）：
 * 让底层文件系统写入失败（目录只读），断言所有写路径如实报错、
 * 零部分状态泄漏（manifest/revision 不变）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { readWorkspaceMeta } from "../../src/storage/registry/identity-projection.js";
import { makeGovernanceHarness } from "../unit/governance-harness.js";

describe("写失败绝不返回成功", () => {
  it("workspace 目录只读：store.write 抛错、治理层收敛为 ok:false；revision/内容不变", async () => {
    const h = makeGovernanceHarness();
    try {
      const first = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "v1\n",
        baseRevision: 0,
        reason: "init",
      });
      assert.equal(first.ok, true);
      const wsDir = h.workspace.layout.workspaceDir(h.id);

      fs.chmodSync(wsDir, 0o500); // 注入：目录不可写 → temp 文件创建失败
      try {
        // store 层：如实抛错（绝不吞错返回 ok）。
        assert.throws(() =>
          h.workspace.write({
            workspaceId: h.id,
            fileName: "MEMORY.md",
            content: "v2\n",
            baseRevision: first.revision,
            reason: "should-fail",
          }),
        );
        // 治理层：收敛为 ok:false（outcome=error），绝不 ok:true。
        const governed = await h.governance.write({
          target: { layer: "workspace", file: "MEMORY.md" },
          workspaceId: h.id,
          content: "v2\n",
          baseRevision: first.revision,
          intent: { kind: "explicit-user-request", reason: "r" },
          mutation: "append",
          reason: "r",
          actor: "user",
        });
        assert.equal(governed.ok, false);
        assert.equal(governed.outcome, "error");
        assert.match(governed.error ?? "", /write failed|EACCES|permission/i);
      } finally {
        fs.chmodSync(wsDir, 0o700);
      }

      // 零部分状态：内容与 revision 保持 v1。
      const load = h.workspace.load(h.id);
      assert.ok(load.ok);
      if (load.ok) {
        assert.equal(load.value.memory.content, "v1\n");
        assert.equal(load.value.meta.revision, first.revision);
      }
    } finally {
      h.cleanup();
    }
  });

  it("master 目录只读：写失败如实上报，manifest revision 不变", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const before = h.master.load();
      assert.ok(before.ok);
      const baseRevision = before.ok ? before.value.manifest.revision : 0;

      fs.chmodSync(h.master.layout.masterDir, 0o500);
      try {
        const governed = await h.governance.write({
          target: { layer: "master", file: "MEMORY.md" },
          workspaceId: h.id,
          content: "v2\n",
          baseRevision,
          intent: { kind: "explicit-user-request", reason: "r" },
          mutation: "append",
          reason: "r",
          actor: "user",
        });
        assert.equal(governed.ok, false, "写失败必须报失败");
      } finally {
        fs.chmodSync(h.master.layout.masterDir, 0o700);
      }
      const after = h.master.load();
      assert.ok(after.ok);
      if (after.ok) {
        assert.equal(after.value.manifest.revision, baseRevision, "manifest revision 不得变化");
      }
    } finally {
      h.cleanup();
    }
  });

  it("CAS 冲突路径同样绝不返回成功", () => {
    const h = makeGovernanceHarness();
    try {
      h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "v1\n",
        baseRevision: 0,
        reason: "init",
      });
      const conflicted = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "v2\n",
        baseRevision: 0, // 过期 base
        reason: "stale",
      });
      assert.equal(conflicted.ok, false);
      assert.equal(conflicted.readBackVerified, false);
      const meta = readWorkspaceMeta(h.workspace.registry, h.id);
      assert.equal(meta!.revision, 1, "冲突写不得推进 revision");
    } finally {
      h.cleanup();
    }
  });

  it("export 写失败（目标目录只读）→ ok:false，无审计假成功", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const outDir = `${h.root}/ro-out`;
      fs.mkdirSync(outDir, { recursive: true });
      fs.chmodSync(outDir, 0o500);
      try {
        const result = await h.governance.exportMemory({
          targetPath: `${outDir}/export.md`,
          content: "x",
          reason: "r",
        });
        assert.equal(result.ok, false);
        assert.equal(result.outcome, "error");
      } finally {
        fs.chmodSync(outDir, 0o700);
      }
    } finally {
      h.cleanup();
    }
  });
});
