/**
 * Phase 8 工作项 1–2：三个 importer 的探测与分类建议（§15.1／§15.2）。
 * 全部基于合成 fixtures；importer.scan 只读。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ZhafronPiMemoryImporter, DEFAULT_WORKSPACE_KEY } from "../../src/storage/migration/zhafron-importer.js";
import { HermesMemoryImporter } from "../../src/storage/migration/hermes-importer.js";
import { GenericMarkdownImporter } from "../../src/storage/migration/generic-importer.js";
import type { SourceEntry } from "../../src/storage/migration/importer.js";
import { makeMigrationHarness } from "./migration-harness.js";

function byPath(entries: readonly SourceEntry[], relativePath: string): SourceEntry {
  const found = entries.find((e) => e.relativePath === relativePath);
  assert.ok(found, `entry missing for ${relativePath}`);
  return found;
}

describe("ZhafronPiMemoryImporter", () => {
  it("分类：USER→master，IDENTITY/MEMORY→workspace，daily→daily，未知→quarantine", () => {
    const h = makeMigrationHarness();
    try {
      const importer = new ZhafronPiMemoryImporter();
      assert.equal(importer.detect(h.zhafronDir), true);
      const { entries, skipped } = importer.scan(h.zhafronDir);

      assert.deepEqual(byPath(entries, "USER.md").suggestedTarget, {
        kind: "master",
        fileName: "USER.md",
      });
      assert.deepEqual(byPath(entries, "IDENTITY.md").suggestedTarget, {
        kind: "workspace",
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        fileName: "IDENTITY.md",
      });
      assert.deepEqual(byPath(entries, "MEMORY.md").suggestedTarget, {
        kind: "workspace",
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        fileName: "MEMORY.md",
      });
      assert.deepEqual(byPath(entries, "daily/2026-01-05.md").suggestedTarget, {
        kind: "workspace-daily",
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        date: "2026-01-05",
      });
      assert.equal(byPath(entries, "SCRATCH-PAD.md").suggestedTarget.kind, "quarantine");
      assert.equal(byPath(entries, "daily/not-a-date.md").suggestedTarget.kind, "quarantine");
      // 非 Markdown → skipped，且带原因。
      const skip = skipped.find((s) => s.relativePath === "notes.txt");
      assert.ok(skip);
      assert.equal(skip.reason, "non-markdown");
      // hash 均为 sha256 前缀。
      for (const entry of entries) assert.match(entry.hash, /^sha256:[0-9a-f]{64}$/);
    } finally {
      h.cleanup();
    }
  });

  it("detect：空目录返回 false", () => {
    const h = makeMigrationHarness();
    try {
      assert.equal(new ZhafronPiMemoryImporter().detect(h.storageRoot), false);
    } finally {
      h.cleanup();
    }
  });
});

describe("HermesMemoryImporter", () => {
  it("global 三文件→master（STANDING→PRINCIPLES），project MEMORY→workspace(project)", () => {
    const h = makeMigrationHarness();
    try {
      const importer = new HermesMemoryImporter();
      assert.equal(importer.detect(h.hermesDir), true);
      const { entries, skipped } = importer.scan(h.hermesDir);

      assert.deepEqual(byPath(entries, "pi-hermes-memory/USER.md").suggestedTarget, {
        kind: "master",
        fileName: "USER.md",
      });
      assert.deepEqual(byPath(entries, "pi-hermes-memory/STANDING.md").suggestedTarget, {
        kind: "master",
        fileName: "PRINCIPLES.md",
      });
      assert.deepEqual(byPath(entries, "pi-hermes-memory/MEMORY.md").suggestedTarget, {
        kind: "master",
        fileName: "MEMORY.md",
      });
      assert.deepEqual(
        byPath(entries, "projects-memory/orbit-bakery/MEMORY.md").suggestedTarget,
        { kind: "workspace", workspaceKey: "orbit-bakery", fileName: "MEMORY.md" },
      );
      assert.equal(byPath(entries, "pi-hermes-memory/UNKNOWN-EXPORT.md").suggestedTarget.kind, "quarantine");

      // 工作项 8：SQLite 状态不复制（索引从 Markdown 重建）；skills 亦 skip。
      const reasons = new Map(skipped.map((s) => [s.relativePath, s.reason]));
      assert.match(reasons.get("pi-hermes-memory/sessions.db") ?? "", /sqlite/);
      assert.match(reasons.get("pi-hermes-memory/sessions.db-wal") ?? "", /sqlite/);
      assert.match(
        reasons.get("projects-memory/orbit-bakery/skills/oven-preheat/SKILL.md") ?? "",
        /skill/,
      );
      assert.ok(!entries.some((e) => e.relativePath.endsWith(".db")));
    } finally {
      h.cleanup();
    }
  });
});

describe("GenericMarkdownImporter", () => {
  it("约定文件名分类；其余 Markdown 一律 quarantine 建议", () => {
    const h = makeMigrationHarness();
    try {
      const importer = new GenericMarkdownImporter();
      assert.equal(importer.detect(h.genericDir), true);
      const { entries } = importer.scan(h.genericDir);

      assert.deepEqual(byPath(entries, "MEMORY.md").suggestedTarget, {
        kind: "workspace",
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        fileName: "MEMORY.md",
      });
      assert.deepEqual(byPath(entries, "DECISIONS.md").suggestedTarget, {
        kind: "workspace",
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        fileName: "DECISIONS.md",
      });
      assert.deepEqual(byPath(entries, "daily/2026-02-01.md").suggestedTarget, {
        kind: "workspace-daily",
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        date: "2026-02-01",
      });
      assert.equal(byPath(entries, "RANDOM-CLIPPINGS.md").suggestedTarget.kind, "quarantine");
    } finally {
      h.cleanup();
    }
  });
});
