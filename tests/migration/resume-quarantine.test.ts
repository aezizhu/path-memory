/**
 * Phase 8 Exit Gate：中断后可恢复重跑；未确认项进入 quarantine（来源
 * 保持完整）；manifest 可逆（revert 清除全部写入物）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  applyToStaging,
  buildInventory,
  migrationLayout,
  revertStaging,
  verifyStaging,
} from "../../src/storage/migration/migrator.js";
import type {
  MigrationConfirmation,
  MigrationInventory,
  MigrationManifest,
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

function confirm(
  inventory: MigrationInventory,
  entryIds: readonly string[],
  workspaceMap: Record<string, string>,
): MigrationConfirmation {
  return {
    schemaVersion: 1,
    planHash: inventory.planHash,
    workspaceMap,
    confirmedEntryIds: [...entryIds],
  };
}

describe("中断恢复与 quarantine", () => {
  it("中断模拟：删除部分写入物与 manifest 后重跑 → 补齐缺失、verify 全绿", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "zhafron-pi-memory", sourceDir: h.zhafronDir }],
        IMPORTERS,
      );
      const confirmation = confirm(
        inventory,
        inventory.entries.map((e) => e.entryId),
        { default: "ws-bakery" },
      );
      const first = applyToStaging(h.storageRoot, inventory, confirmation);
      const layout = migrationLayout(h.storageRoot, first.migrationId);

      // 模拟写到一半被 kill：删掉一个 staged 文件、截断另一个、删 manifest。
      const victim = path.join(layout.stagingDir, "workspaces", "ws-bakery", "MEMORY.md");
      const truncated = path.join(layout.stagingDir, "master", "USER.md");
      fs.rmSync(victim);
      fs.writeFileSync(truncated, "半截");
      fs.rmSync(layout.manifestPath);

      const rerun = applyToStaging(h.storageRoot, inventory, confirmation);
      assert.equal(rerun.migrationId, first.migrationId);
      assert.equal(rerun.written, 2); // 恰好补齐两处损伤
      assert.ok(fs.existsSync(victim));
      const verify = verifyStaging(h.storageRoot, first.migrationId);
      assert.deepEqual(verify.issues, []);
    } finally {
      h.cleanup();
    }
  });

  it("未确认条目 → quarantine 副本＋manifest 记录原因；来源完整", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "generic-markdown", sourceDir: h.genericDir }],
        IMPORTERS,
      );
      const sourcesBefore = snapshotTree(h.genericDir);
      // 只确认 MEMORY.md；其余（DECISIONS／daily／clippings）未确认。
      const memoryEntry = inventory.entries.find((e) => e.relativePath === "MEMORY.md")!;
      const result = applyToStaging(
        h.storageRoot,
        inventory,
        confirm(inventory, [memoryEntry.entryId], { default: "ws-star" }),
      );
      assert.equal(result.stagedCount, 1);
      assert.equal(result.quarantinedCount, inventory.entries.length - 1);

      const manifest = JSON.parse(
        fs.readFileSync(migrationLayout(h.storageRoot, result.migrationId).manifestPath, "utf-8"),
      ) as MigrationManifest;
      const decisions = manifest.entries.find((e) => e.relativePath === "DECISIONS.md")!;
      assert.equal(decisions.status, "quarantined");
      assert.match(decisions.quarantineReason ?? "", /not-confirmed/);
      // quarantine 副本存在且与来源一致。
      const quarantined = path.join(result.migrationDir, ...decisions.stagedPath.split("/"));
      assert.equal(
        fs.readFileSync(quarantined, "utf-8"),
        fs.readFileSync(path.join(h.genericDir, "DECISIONS.md"), "utf-8"),
      );
      // 来源目录逐字节未动（quarantine 是复制不是搬移）。
      assert.equal(assertSameTree(sourcesBefore, snapshotTree(h.genericDir)), null);
      // 混合状态下 verify 依然全绿（quarantine 副本也校验 hash）。
      assert.deepEqual(verifyStaging(h.storageRoot, result.migrationId).issues, []);
    } finally {
      h.cleanup();
    }
  });

  it("workspaceKey 无确认映射 → 条目落 quarantine 而非猜测目标", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "pi-hermes-memory", sourceDir: h.hermesDir }],
        IMPORTERS,
      );
      // 确认全部但不提供 orbit-bakery 的映射。
      const result = applyToStaging(
        h.storageRoot,
        inventory,
        confirm(inventory, inventory.entries.map((e) => e.entryId), {}),
      );
      const manifest = result.manifest;
      const project = manifest.entries.find(
        (e) => e.relativePath === "projects-memory/orbit-bakery/MEMORY.md",
      )!;
      assert.equal(project.status, "quarantined");
      assert.match(project.quarantineReason ?? "", /workspaceKey 未确认映射/);
    } finally {
      h.cleanup();
    }
  });

  it("revert：按 manifest 清除全部写入物（可逆）；来源不受影响", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [{ importerId: "zhafron-pi-memory", sourceDir: h.zhafronDir }],
        IMPORTERS,
      );
      const confirmation = confirm(
        inventory,
        inventory.entries.map((e) => e.entryId),
        { default: "ws-bakery" },
      );
      const sourcesBefore = snapshotTree(h.zhafronDir);
      const result = applyToStaging(h.storageRoot, inventory, confirmation);
      const reverted = revertStaging(h.storageRoot, result.migrationId);
      assert.equal(reverted.removed, inventory.entries.length);
      assert.equal(fs.existsSync(result.migrationDir), false);
      assert.equal(assertSameTree(sourcesBefore, snapshotTree(h.zhafronDir)), null);
      const audits = readRecentAuditEvents(path.join(h.storageRoot, "audit"), {
        event: "migration-reverted",
      });
      assert.equal(audits.length, 1);
    } finally {
      h.cleanup();
    }
  });
});
