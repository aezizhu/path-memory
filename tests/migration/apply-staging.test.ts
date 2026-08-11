/**
 * Phase 8 工作项 4–6＋Exit Gate：确认映射 → staging 写入（不碰
 * production store）→ schema／权限／hash／检索验证；同输入幂等；
 * 重复目标与来源漂移拒绝。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  applyToStaging,
  buildInventory,
  verifyStaging,
} from "../../src/storage/migration/migrator.js";
import type {
  MigrationConfirmation,
  MigrationInventory,
} from "../../src/storage/migration/migrator.js";
import { ZhafronPiMemoryImporter } from "../../src/storage/migration/zhafron-importer.js";
import { HermesMemoryImporter } from "../../src/storage/migration/hermes-importer.js";
import { GenericMarkdownImporter } from "../../src/storage/migration/generic-importer.js";
import { readRecentAuditEvents } from "../../src/storage/registry/atomic-file.js";
import { makeMigrationHarness, snapshotTree, assertSameTree } from "./migration-harness.js";

const IMPORTERS = [
  new ZhafronPiMemoryImporter(),
  new HermesMemoryImporter(),
  new GenericMarkdownImporter(),
];

/** 确认全部条目（quarantine 建议保持原样）＋固定 workspace 映射。 */
function confirmAll(
  inventory: MigrationInventory,
  workspaceMap: Record<string, string>,
): MigrationConfirmation {
  return {
    schemaVersion: 1,
    planHash: inventory.planHash,
    workspaceMap,
    confirmedEntryIds: inventory.entries.map((e) => e.entryId),
  };
}

describe("applyToStaging + verifyStaging", () => {
  it("staging 写入不碰 production store；verify 全绿；同输入重跑零写入（幂等）", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "pi-hermes-memory", sourceDir: h.hermesDir }],
        IMPORTERS,
      );
      const confirmation = confirmAll(inventory, { "orbit-bakery": "ws-orbit-bakery" });
      const sourcesBefore = snapshotTree(path.join(h.root, "sources"));

      const first = applyToStaging(h.storageRoot, inventory, confirmation);
      assert.ok(first.written > 0);
      assert.equal(first.stagedCount, 4); // global 3 + project MEMORY
      assert.equal(first.quarantinedCount, 1); // UNKNOWN-EXPORT.md

      // production store 目录（master/／workspaces/）零创建。
      assert.equal(fs.existsSync(path.join(h.storageRoot, "master")), false);
      assert.equal(fs.existsSync(path.join(h.storageRoot, "workspaces")), false);
      // staging 落位。
      const stagedMaster = path.join(first.migrationDir, "staging", "master", "PRINCIPLES.md");
      assert.ok(fs.existsSync(stagedMaster));
      assert.ok(
        fs.existsSync(
          path.join(first.migrationDir, "staging", "workspaces", "ws-orbit-bakery", "MEMORY.md"),
        ),
      );
      // staged 内容与来源逐字节一致。
      assert.equal(
        fs.readFileSync(stagedMaster, "utf-8"),
        fs.readFileSync(path.join(h.hermesDir, "pi-hermes-memory", "STANDING.md"), "utf-8"),
      );

      // §15.3 第 5 步：schema／权限／hash／检索验证全绿。
      const verify = verifyStaging(h.storageRoot, first.migrationId);
      assert.deepEqual(verify.issues, []);
      assert.equal(verify.ok, true);

      // Exit Gate：来源文件仍完整存在。
      assert.equal(
        assertSameTree(sourcesBefore, snapshotTree(path.join(h.root, "sources"))),
        null,
      );

      // 幂等：同输入重跑 → 同 migrationId、零新写入。
      const second = applyToStaging(h.storageRoot, inventory, confirmation);
      assert.equal(second.migrationId, first.migrationId);
      assert.equal(second.written, 0);
      assert.equal(second.alreadyStaged, first.written);
      assert.equal(second.manifest.createdAt, first.manifest.createdAt);

      // 审计留痕。
      const audits = readRecentAuditEvents(path.join(h.storageRoot, "audit"), {
        event: "migration-staged",
      });
      assert.equal(audits.length, 2);
    } finally {
      h.cleanup();
    }
  });

  it("确认对象 planHash 失配 → 拒绝且零写入", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "generic-markdown", sourceDir: h.genericDir }],
        IMPORTERS,
      );
      const stale = { ...confirmAll(inventory, { default: "ws-star" }), planHash: "sha256:0000" };
      assert.throws(() => applyToStaging(h.storageRoot, inventory, stale), /planHash mismatch/);
      assert.equal(fs.existsSync(h.storageRoot), false);
    } finally {
      h.cleanup();
    }
  });

  it("两条已确认条目落同一目标 → 硬拒绝且零写入（冲突须在确认阶段裁决）", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [
          { importerId: "zhafron-pi-memory", sourceDir: h.zhafronDir },
          { importerId: "pi-hermes-memory", sourceDir: h.hermesDir },
        ],
        IMPORTERS,
      );
      // 两个 USER.md 均确认 → master/USER.md 重复。
      const confirmation = confirmAll(inventory, {
        default: "ws-a",
        "orbit-bakery": "ws-b",
      });
      assert.throws(
        () => applyToStaging(h.storageRoot, inventory, confirmation),
        /duplicate confirmed target master\/USER\.md/,
      );
      assert.equal(fs.existsSync(h.storageRoot), false);
    } finally {
      h.cleanup();
    }
  });

  it("dry-run 后来源被改动（drift）→ apply 拒绝，要求重新 dry-run", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "zhafron-pi-memory", sourceDir: h.zhafronDir }],
        IMPORTERS,
      );
      fs.appendFileSync(path.join(h.zhafronDir, "MEMORY.md"), "\n- 事后追加的行\n");
      const confirmation = confirmAll(inventory, { default: "ws-a" });
      assert.throws(
        () => applyToStaging(h.storageRoot, inventory, confirmation),
        /source drift detected/,
      );
    } finally {
      h.cleanup();
    }
  });

  it("verify 检出 staged 文件损坏（hash 失配）", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "generic-markdown", sourceDir: h.genericDir }],
        IMPORTERS,
      );
      const result = applyToStaging(h.storageRoot, inventory, confirmAll(inventory, { default: "ws-star" }));
      const target = path.join(result.migrationDir, "staging", "workspaces", "ws-star", "MEMORY.md");
      fs.writeFileSync(target, "被篡改的内容\n");
      const verify = verifyStaging(h.storageRoot, result.migrationId);
      assert.equal(verify.ok, false);
      assert.ok(verify.issues.some((i) => i.includes("staged hash mismatch")));
    } finally {
      h.cleanup();
    }
  });
});
