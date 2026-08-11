/**
 * Phase 8 工作项 3＋Exit Gate「dry-run 零写入」：inventory 生成（来源／
 * hash／分类建议／冲突）不产生任何文件系统写入；同输入 planHash 恒定。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildInventory } from "../../src/storage/migration/migrator.js";
import { ZhafronPiMemoryImporter } from "../../src/storage/migration/zhafron-importer.js";
import { HermesMemoryImporter } from "../../src/storage/migration/hermes-importer.js";
import { GenericMarkdownImporter } from "../../src/storage/migration/generic-importer.js";
import { makeMigrationHarness, snapshotTree, assertSameTree } from "./migration-harness.js";

const IMPORTERS = [
  new ZhafronPiMemoryImporter(),
  new HermesMemoryImporter(),
  new GenericMarkdownImporter(),
];

describe("dry-run inventory", () => {
  it("零写入：扫描前后来源树逐字节一致，storage root 不被创建", () => {
    const h = makeMigrationHarness();
    try {
      const before = snapshotTree(h.root);
      const inventory = buildInventory(
        [
          { importerId: "zhafron-pi-memory", sourceDir: h.zhafronDir },
          { importerId: "pi-hermes-memory", sourceDir: h.hermesDir },
          { importerId: "generic-markdown", sourceDir: h.genericDir },
        ],
        IMPORTERS,
      );
      assert.ok(inventory.entries.length > 0);
      assert.equal(assertSameTree(before, snapshotTree(h.root)), null);
      assert.equal(fs.existsSync(h.storageRoot), false);
    } finally {
      h.cleanup();
    }
  });

  it("同输入重复 dry-run：planHash 与条目集合恒定（幂等）", () => {
    const h = makeMigrationHarness();
    try {
      const sources = [{ importerId: "zhafron-pi-memory", sourceDir: h.zhafronDir }];
      const first = buildInventory(sources, IMPORTERS);
      const second = buildInventory(sources, IMPORTERS);
      assert.equal(first.planHash, second.planHash);
      assert.deepEqual(first.entries, second.entries);
    } finally {
      h.cleanup();
    }
  });

  it("冲突检测：zhafron 与 hermes 同时建议 master USER.md → conflicts 报告", () => {
    const h = makeMigrationHarness();
    try {
      const inventory = buildInventory(
        [
          { importerId: "zhafron-pi-memory", sourceDir: h.zhafronDir },
          { importerId: "pi-hermes-memory", sourceDir: h.hermesDir },
        ],
        IMPORTERS,
      );
      const conflict = inventory.conflicts.find((c) => c.targetKey === "master/USER.md");
      assert.ok(conflict, "expected master/USER.md conflict");
      assert.deepEqual(
        [...conflict.entryIds].sort(),
        ["pi-hermes-memory:pi-hermes-memory/USER.md", "zhafron-pi-memory:USER.md"],
      );
    } finally {
      h.cleanup();
    }
  });

  it("importer 不认识来源目录（detect 失败）→ 显式报错，不产出空 inventory", () => {
    const h = makeMigrationHarness();
    try {
      assert.throws(
        () =>
          buildInventory(
            [{ importerId: "pi-hermes-memory", sourceDir: h.zhafronDir }],
            IMPORTERS,
          ),
        /does not recognize/,
      );
    } finally {
      h.cleanup();
    }
  });

  it("CLI dry-run：退出码 0、stdout 为 inventory JSON、storage root 零创建", () => {
    const h = makeMigrationHarness();
    try {
      const script = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "..",
        "scripts",
        "migrate.ts",
      );
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          script,
          "dry-run",
          "--storage-root",
          h.storageRoot,
          "--source",
          `zhafron-pi-memory:${h.zhafronDir}`,
        ],
        { encoding: "utf-8", cwd: path.dirname(script) },
      );
      assert.equal(result.status, 0, result.stderr);
      const inventory = JSON.parse(result.stdout) as { entries: unknown[] };
      assert.ok(inventory.entries.length > 0);
      assert.equal(fs.existsSync(h.storageRoot), false);
    } finally {
      h.cleanup();
    }
  });
});
