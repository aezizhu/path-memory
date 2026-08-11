/**
 * reportBack／result 校验（02-架构方案 §10.2／§10.3 第 3 层）：
 * 回传抽取、固定 schema 校验、差异报告（report-invalid 的证据）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractReportCandidate,
  validateReportBack,
} from "../../src/collaboration/report-back.js";
import { makeEnvelope } from "./handoff-fixtures.js";

const CRITERIA = ["tests pass", "doc updated"];

function reportText(overrides: Partial<{ summary: string; verdicts: unknown[] }> = {}): string {
  const body = {
    summary: overrides.summary ?? "done",
    verdicts:
      overrides.verdicts ??
      CRITERIA.map((c) => ({ criterion: c, met: true, evidence: "src/a.ts:12" })),
  };
  return `工作完成。\n\n\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\`\n`;
}

describe("reportBack 校验（§10.2 固定 schema）", () => {
  it("抽取：取最后一条消息中最后一个可解析 json fence", () => {
    const candidate = extractReportCandidate([
      "中间消息",
      reportText({ summary: "final" }),
    ]) as { summary: string };
    assert.equal(candidate.summary, "final");
    // 整段裸 JSON 也可抽取。
    const bare = extractReportCandidate(['{"summary":"bare","verdicts":[]}']) as { summary: string };
    assert.equal(bare.summary, "bare");
    // 无 JSON → null。
    assert.equal(extractReportCandidate(["只有普通文本"]), null);
  });

  it("通过：verdicts 覆盖全部 criteria → HandoffResult（含 exitCode/usage/completedAt）", () => {
    const envelope = makeEnvelope({ successCriteria: CRITERIA });
    const candidate = extractReportCandidate([reportText()]);
    const validation = validateReportBack(envelope, candidate, {
      exitCode: 0,
      usage: { inputTokens: 10, outputTokens: 20 },
    });
    assert.ok(validation.ok);
    assert.equal(validation.result.summary, "done");
    assert.equal(validation.result.exitCode, 0);
    assert.equal(validation.result.usage?.outputTokens, 20);
    assert.equal(validation.result.verdicts.length, 2);
    assert.match(validation.result.completedAt, /\+08:00$/, "完成时间统一 Asia/Singapore");
  });

  it("缺失 verdict：逐条差异指出未判定的 criterion", () => {
    const envelope = makeEnvelope({ successCriteria: CRITERIA });
    const candidate = extractReportCandidate([
      reportText({ verdicts: [{ criterion: "tests pass", met: true, evidence: "x:1" }] }),
    ]);
    const validation = validateReportBack(envelope, candidate, { exitCode: 0, usage: null });
    assert.ok(!validation.ok);
    assert.ok(validation.diffs.some((d) => d.includes("doc updated")));
  });

  it("结构非法：空 summary／空 evidence／met 非布尔均产生差异", () => {
    const envelope = makeEnvelope({ successCriteria: ["c1"] });
    const validation = validateReportBack(
      envelope,
      { summary: " ", verdicts: [{ criterion: "c1", met: "yes", evidence: "" }] },
      { exitCode: 0, usage: null },
    );
    assert.ok(!validation.ok);
    assert.ok(validation.diffs.length >= 2);
  });

  it("candidate 为 null（无回传）→ 差异明确指出 result 缺失", () => {
    const envelope = makeEnvelope();
    const validation = validateReportBack(envelope, null, { exitCode: 0, usage: null });
    assert.ok(!validation.ok);
    assert.ok(validation.diffs[0]!.includes("result 缺失"));
  });
});
