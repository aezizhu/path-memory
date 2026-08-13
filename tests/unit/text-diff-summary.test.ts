/**
 * summarizeDiff 单测（core/services/text-diff）——不可滚动确认控件内联摘要。
 *
 * 契约:净增删行数 + 前若干条变更行,双上限(行数＋字节)严格有界;跳过上下文
 * 行;超限以省略提示收尾且指向对话流完整 diff;绝不塞入可能被截断的整块 diff。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { diffLines, summarizeDiff } from "../../src/core/services/text-diff.js";

describe("summarizeDiff", () => {
  it("报告净增删行数", () => {
    const diff = diffLines("a\nb\nc", "a\nB\nc\nd");
    const s = summarizeDiff(diff);
    assert.match(s, /变更摘要：\+2 行 \/ -1 行/); // -b +B +d
  });

  it("只保留变更行,跳过上下文行", () => {
    const diff = diffLines("keep1\nkeep2\nold", "keep1\nkeep2\nnew");
    const s = summarizeDiff(diff);
    assert.ok(!s.includes("  keep1"), "不含上下文行");
    assert.ok(s.includes("- old") && s.includes("+ new"), "含变更行");
  });

  it("行数上限:超出以省略提示收尾并指向完整 diff", () => {
    const before = Array.from({ length: 50 }, (_, i) => `old${i}`).join("\n");
    const after = Array.from({ length: 50 }, (_, i) => `new${i}`).join("\n");
    const s = summarizeDiff(diffLines(before, after), { maxChangedLines: 5 });
    const shown = s.split("\n").filter((l) => l.startsWith("+ ") || l.startsWith("- ")).length;
    assert.equal(shown, 5, "只展示 5 条变更行");
    assert.match(s, /另有 \d+ 行变更，完整 diff 见上方对话/);
  });

  it("字节上限:严格有界(防溢出不可滚动控件)", () => {
    const before = Array.from({ length: 200 }, (_, i) => `x${i}`).join("\n");
    const after = Array.from({ length: 200 }, (_, i) => `y${i}`).join("\n");
    const s = summarizeDiff(diffLines(before, after), { maxBytes: 300, maxChangedLines: 999 });
    assert.ok(Buffer.byteLength(s) <= 300 + 80, "总字节受 maxBytes 约束(含收尾提示余量)");
    assert.match(s, /完整 diff 见上方对话/);
  });

  it("无变更:明示无内容变更", () => {
    assert.match(summarizeDiff(diffLines("same", "same")), /无内容变更/);
  });

  it("永不内联整块 diff 的 ── diff ── 标记(与对话流完整 diff 区分)", () => {
    const s = summarizeDiff(diffLines("a", "b"));
    assert.ok(!s.includes("── diff ──"), "摘要用独立 header,不冒充完整 diff");
  });
});
