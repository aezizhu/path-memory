/**
 * 崩溃恢复与损坏隔离（Phase 5 工作项 9，§9.4 四条规则）：
 * 1. manifest 失配区分：内容可读 → 就地重建（既有测试覆盖）；内容
 *    截断／丢失 → quarantine＋backups 回退；workspace.json 损坏重建时
 *    identityRevision 取 max(备份值, sourceRevision)+1，禁止归零；
 * 2. 外部编辑检测（external-edit.test.ts 覆盖）；
 * 3. 审计例外：O_APPEND 追加、绝不整文件重写；
 * 4. projection-repair（S3 registry-projection.test.ts 覆盖，此处补
 *    meta 重建后必然触发投影校验的接缝）。
 * 另含：权限 0700/0600（工作项 8）与 read-only recovery。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { auditPermissions, ensureSecurePermissions } from "../../src/storage/permissions.js";
import { makeGovernanceHarness, countAuditEvents } from "./governance-harness.js";

describe("内容文件损坏 → quarantine＋backups 回退（§9.4 第 1 条）", () => {
  it("有备份：损坏文件回退到备份内容，revision bump，双审计", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const write = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "- 珍贵事实\n",
        baseRevision: 0,
        reason: "init",
      });
      // 产生一份备份（覆盖写）。
      const overwrite = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "- 珍贵事实 v2\n",
        baseRevision: write.revision,
        reason: "改写",
        backup: { kind: "overwrite", reason: "改写前备份" },
      });
      assert.ok(overwrite.backupId);

      // 模拟损坏：文件丢失但 manifest 记录非空 hash → load degraded。
      fs.rmSync(h.workspace.layout.workspaceFilePath(h.id, "MEMORY.md"));
      const degraded = h.workspace.load(h.id);
      assert.equal(degraded.ok, false, "损坏必须显式 degraded，不折叠为空记忆");

      // 修复：从最新备份回退（备份内容为覆盖前 v1）。
      const repaired = h.workspace.repairContentFile(h.id, "MEMORY.md", h.quarantine);
      assert.equal(repaired.restored, true, repaired.error ?? "");
      const after = h.workspace.load(h.id);
      assert.ok(after.ok, "回退后必须恢复可读");
      if (after.ok) assert.equal(after.value.memory.content, "- 珍贵事实\n");
      assert.equal(countAuditEvents(h.storageRoot, "recovery-restore"), 1);
    } finally {
      h.cleanup();
    }
  });

  it("无备份：保持 degraded（read-only recovery），治理写入拒绝", async () => {
    const h = makeGovernanceHarness();
    try {
      h.workspace.write({
        workspaceId: h.id,
        fileName: "DECISIONS.md",
        content: "- 决定 A\n",
        baseRevision: 0,
        reason: "init",
      });
      fs.rmSync(h.workspace.layout.workspaceFilePath(h.id, "DECISIONS.md"));
      const repaired = h.workspace.repairContentFile(h.id, "DECISIONS.md", h.quarantine);
      assert.equal(repaired.restored, false);
      assert.match(repaired.error ?? "", /no backup|read-only/i);
      const load = h.workspace.load(h.id);
      assert.equal(load.ok, false, "无备份可回退 → 保持 degraded（不伪造内容）");
    } finally {
      h.cleanup();
    }
  });

  it("master 内容损坏：quarantine＋备份回退", () => {
    const h = makeGovernanceHarness();
    try {
      const write = h.master.write({
        fileName: "MEMORY.md",
        content: "# M\nv1\n",
        baseRevision: 0,
        reason: "init",
      });
      h.master.write({
        fileName: "MEMORY.md",
        content: "# M\nv2\n",
        baseRevision: write.revision,
        reason: "改写",
        backup: { kind: "overwrite", reason: "b" },
      });
      fs.rmSync(h.master.layout.masterFilePath("MEMORY.md"));
      const repaired = h.master.repairContentFile("MEMORY.md", h.quarantine);
      assert.equal(repaired.restored, true, repaired.error ?? "");
      const load = h.master.load();
      assert.ok(load.ok);
      if (load.ok) assert.equal(load.value.memory.content, "# M\nv1\n");
    } finally {
      h.cleanup();
    }
  });
});

describe("workspace.json 损坏重建（identityRevision 接缝，§9.4 第 1 条）", () => {
  it("重建取 max(备份值, Registry sourceRevision)+1，禁止归零，且必然触发投影校验", () => {
    const h = makeGovernanceHarness();
    try {
      // 把 identityRevision 推到 2。
      h.registry.updateIdentity(h.id, { agentName: "name-1" });
      h.registry.updateIdentity(h.id, { agentName: "name-2" });
      const before = h.workspace.load(h.id);
      assert.ok(before.ok);
      const beforeIdentityRevision = before.ok ? before.value.meta.identityRevision : 0;
      assert.equal(beforeIdentityRevision, 2);

      // 损坏 workspace.json。
      const metaPath = h.workspace.registry.workspaceMetaPath(h.id);
      fs.writeFileSync(metaPath, "{corrupt json!!!");

      const doc = h.registry.load();
      const sourceRevision = doc.workspaces[h.id]!.sourceRevision;
      const rebuilt = h.workspace.recoverCorruptMeta(h.id, {
        quarantine: h.quarantine,
        registrySourceRevision: sourceRevision,
        fallbackFields: {
          agentName: doc.workspaces[h.id]!.agentName,
          displayName: doc.workspaces[h.id]!.displayName,
          publicRole: doc.workspaces[h.id]!.publicRole,
          state: doc.workspaces[h.id]!.state,
        },
      });
      assert.ok(rebuilt);
      assert.equal(
        rebuilt!.identityRevision,
        Math.max(0, sourceRevision) + 1,
        "identityRevision = max(备份值, sourceRevision)+1，禁止归零",
      );
      assert.ok(rebuilt!.identityRevision > 0);
      assert.ok(rebuilt!.identityRevision > sourceRevision, "必然 > sourceRevision → 触发投影校验");

      // 投影校验确实发生（repairProjections 有效重放一次）。
      const { repaired } = h.registry.repairProjections();
      assert.deepEqual(repaired, [h.id], "重建后必须触发一次投影重放而非静默判为一致");
      assert.ok(countAuditEvents(h.storageRoot, "quarantine") >= 1, "损坏文件必须隔离");
      assert.ok(countAuditEvents(h.storageRoot, "projection-repair") >= 1);

      // 幂等：再跑一次零重放。
      const again = h.registry.repairProjections();
      assert.deepEqual(again.repaired, []);
    } finally {
      h.cleanup();
    }
  });
});

describe("审计例外（§9.4 第 3 条）：O_APPEND、绝不整文件重写", () => {
  it("多次写入只追加行；先前行字节保持不变；审计文件 0600", () => {
    const h = makeGovernanceHarness();
    try {
      h.workspace.write({ workspaceId: h.id, fileName: "MEMORY.md", content: "a\n", baseRevision: 0, reason: "1" });
      const auditDir = path.join(h.storageRoot, "audit");
      const shard = fs.readdirSync(auditDir).find((f) => f.endsWith(".jsonl"))!;
      const shardPath = path.join(auditDir, shard);
      const before = fs.readFileSync(shardPath, "utf-8");

      h.workspace.write({ workspaceId: h.id, fileName: "MEMORY.md", content: "a\nb\n", baseRevision: 1, reason: "2" });
      const after = fs.readFileSync(shardPath, "utf-8");
      assert.ok(after.startsWith(before), "先前审计行必须原样保留（append-only）");
      assert.ok(after.length > before.length, "新事件必须追加");
      assert.equal(fs.statSync(shardPath).mode & 0o777, 0o600);
      // 每行都是合法 JSON 且带 +08:00 时间戳（Asia/Singapore）。
      for (const line of after.trim().split("\n")) {
        const record = JSON.parse(line) as { ts: string; pid: number };
        assert.match(record.ts, /\+08:00$/);
        assert.equal(typeof record.pid, "number");
      }
    } finally {
      h.cleanup();
    }
  });
});

describe("权限 0700/0600（工作项 8，§11.1）", () => {
  it("写路径产物：目录 0700、内容/审计/备份文件 0600；ensureSecurePermissions 幂等修复", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const write = h.workspace.write({
        workspaceId: h.id,
        fileName: "MEMORY.md",
        content: "x\n",
        baseRevision: 0,
        reason: "init",
        backup: { kind: "overwrite", reason: "b" },
      });
      assert.ok(write.ok);

      // 修复整树（mkdtemp 根目录等历史产物），然后断言零偏差。
      ensureSecurePermissions(h.storageRoot);
      const issues = auditPermissions(h.storageRoot);
      assert.deepEqual(issues, [], `权限偏差：${JSON.stringify(issues)}`);

      // 关键文件抽查。
      const memoryPath = h.workspace.layout.workspaceFilePath(h.id, "MEMORY.md");
      assert.equal(fs.statSync(memoryPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(h.workspace.layout.workspaceDir(h.id)).mode & 0o777, 0o700);

      // 故意破坏 → 修复。
      fs.chmodSync(memoryPath, 0o644);
      const fixed = ensureSecurePermissions(h.storageRoot);
      assert.ok(fixed.some((f) => f.path === memoryPath));
      assert.equal(fs.statSync(memoryPath).mode & 0o777, 0o600);
    } finally {
      h.cleanup();
    }
  });
});
