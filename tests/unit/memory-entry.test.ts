/**
 * 结构化记忆条目（Phase 5 工作项 6）：来源、confidence、evidence status
 * 与 supersession（新事实取代旧事实：旧条目标注保留，不删除）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  activeEntries,
  applySupersession,
  formatMemoryEntry,
  parseMemoryEntries,
} from "../../src/core/services/memory-entry.js";

const META = {
  id: "e-1",
  source: "user" as const,
  confidence: 1,
  evidenceStatus: "user-asserted" as const,
  createdAt: "2026-08-11T10:00:00+08:00",
  supersedes: null,
  supersededBy: null,
};

describe("条目格式与元数据", () => {
  it("format → parse 往返保留来源/confidence/evidenceStatus", () => {
    const text = formatMemoryEntry("部署统一走 systemd-run", META);
    const entries = parseMemoryEntries(text);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.text, "部署统一走 systemd-run");
    assert.equal(entries[0]!.meta.source, "user");
    assert.equal(entries[0]!.meta.confidence, 1);
    assert.equal(entries[0]!.meta.evidenceStatus, "user-asserted");
  });

  it("容忍手写内容混排（无元数据行的文本不产生条目）", () => {
    const content = "# 标题\n\n随手笔记一行\n\n" + formatMemoryEntry("事实", META) + "\n";
    const entries = parseMemoryEntries(content);
    assert.equal(entries.length, 1);
  });
});

describe("supersession（工作项 6）", () => {
  it("新事实取代旧事实：旧条目保留并标注 supersededBy，新条目携带 supersedes", () => {
    const v1 = formatMemoryEntry("端口是 8080", META) + "\n";
    const v2 = applySupersession(v1, "e-1", "端口改为 9090", {
      id: "e-2",
      source: "user",
      confidence: 1,
      evidenceStatus: "user-asserted",
      createdAt: "2026-08-11T11:00:00+08:00",
    });
    const entries = parseMemoryEntries(v2);
    assert.equal(entries.length, 2, "旧条目必须保留（不删除）");
    const old = entries.find((e) => e.meta.id === "e-1")!;
    const neo = entries.find((e) => e.meta.id === "e-2")!;
    assert.equal(old.meta.supersededBy, "e-2");
    assert.equal(neo.meta.supersedes, "e-1");
    assert.match(v2, /端口是 8080/, "旧文本原样保留");

    const active = activeEntries(v2);
    assert.equal(active.length, 1);
    assert.equal(active[0]!.meta.id, "e-2", "现行有效条目只剩新事实");
  });

  it("目标条目不存在时原样追加（supersedes 为 null）", () => {
    const out = applySupersession("", "missing-id", "新事实", {
      id: "e-3",
      source: "model",
      confidence: 0.6,
      evidenceStatus: "unverified",
      createdAt: "2026-08-11T12:00:00+08:00",
    });
    const entries = parseMemoryEntries(out);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.meta.supersedes, null);
  });
});
