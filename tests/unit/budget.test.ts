/**
 * 上下文预算测试（Phase 4 工作项 4／§6.6 超限保护／§13 三段预算／FR-11）：
 * - 三段字节预算各自执法；
 * - 超限时 protected principles 完整保留、低优先级先裁；
 * - 截断显式标注并提示整理（不静默截断）；
 * - 检索段超限丢弃并如实报告丢弃数；
 * - protected 单独超预算 → 完整保留＋overrun 告警。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { composeContext } from "../../src/core/services/composer.js";
import { DEFAULT_CONTEXT_BUDGET } from "../../src/core/domain/memory-types.js";
import type { RetrievedMemoryItem } from "../../src/core/domain/memory-types.js";
import { FIXED_WORKSPACE_ID, makeMaster, makeWorkspace } from "./composer-fixtures.js";

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf-8");
}

describe("三段预算（§13 contextBudgetBytes）", () => {
  it("默认预算下正常内容不截断，占用如实上报", () => {
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster(),
      workspace: makeWorkspace(),
    });
    const b = result.budget;
    assert.deepEqual(b.limits, DEFAULT_CONTEXT_BUDGET);
    assert.ok(b.masterCoreBytes > 0 && b.masterCoreBytes <= b.limits.masterCore);
    assert.ok(b.workspaceCoreBytes > 0 && b.workspaceCoreBytes <= b.limits.workspaceCore);
    assert.equal(b.protectedOverrunBytes, 0);
    assert.equal(b.droppedRetrievedCount, 0);
    assert.ok(b.sections.every((s) => s.truncatedBytes === 0));
  });

  it("masterCore 超限：principles 完整保留，低优先级（共享记忆→基线身份→用户）先裁", () => {
    const principles = "PROTECTED-规则：绝不保存 secret，绝不静默截断本条。";
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster({
        principles,
        memory: "M".repeat(3000),
        baseIdentity: "B".repeat(500),
        user: "U-重要用户资料。",
      }),
      workspace: makeWorkspace(),
      budget: { masterCore: 1024, workspaceCore: 24_576, retrieved: 16_384 },
    });
    // protected 内容逐字保留。
    assert.ok(result.text.includes(principles), "protected principles 必须完整注入");
    // 共享长期记忆（trimOrder 最大）先被裁。
    const memorySection = result.budget.sections.find(
      (s) => s.title === "Master: Shared Long-term Memory",
    )!;
    assert.ok(memorySection.truncatedBytes > 0, "低优先级段应被截断");
    const principlesSection = result.budget.sections.find(
      (s) => s.title === "Master: Protected Principles",
    )!;
    assert.equal(principlesSection.truncatedBytes, 0);
    // 计入预算的内容字节 ≤ 上限。
    assert.ok(result.budget.masterCoreBytes <= 1024);
    // 截断显式标注＋整理提示（FR-11：不静默截断）。
    assert.match(result.text, /超出预算截断 \d+ 字节/);
    assert.match(result.text, /FR-11/);
  });

  it("protected principles 单独超预算 → 完整保留并报告 overrun（不截断关键安全规则）", () => {
    const bigPrinciples = `安全规则起始。${"P".repeat(2048)}安全规则结尾。`;
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster({ principles: bigPrinciples, memory: "", user: "", baseIdentity: "" }),
      workspace: makeWorkspace(),
      budget: { masterCore: 256, workspaceCore: 24_576, retrieved: 16_384 },
    });
    assert.ok(result.text.includes(bigPrinciples), "超预算也必须完整保留 protected 内容");
    assert.ok(result.budget.protectedOverrunBytes > 0);
    assert.match(result.text, /protected principles 超出 masterCore 预算 \d+ 字节，已完整保留/);
  });

  it("workspaceCore 超限：Decisions → Memory → Identity 顺序裁剪，Identity 最后", () => {
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster(),
      workspace: makeWorkspace({
        identity: "身份增量：board-agent。",
        memory: "W".repeat(600),
        decisions: "D".repeat(600),
      }),
      budget: { masterCore: 16_384, workspaceCore: 800, retrieved: 16_384 },
    });
    const find = (title: string) => result.budget.sections.find((s) => s.title === title)!;
    assert.ok(find("Workspace Decisions").truncatedBytes > 0, "Decisions 先裁");
    assert.equal(find("Workspace Agent Identity").truncatedBytes, 0, "Identity 最后裁（此处不裁）");
    assert.ok(result.budget.workspaceCoreBytes <= 800);
    assert.ok(result.text.includes("身份增量：board-agent。"));
  });

  it("degraded 段不参与预算裁剪：极小预算下降级提示仍完整可见", () => {
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: null,
      masterError: "master unreadable",
      workspace: makeWorkspace(),
      budget: { masterCore: 16, workspaceCore: 24_576, retrieved: 16_384 },
    });
    assert.match(result.text, /## Master: DEGRADED/);
    assert.match(result.text, /禁止声称继承成功/);
  });
});

describe("检索段预算（§6.6：优先压缩低优先级检索结果）", () => {
  function items(count: number, excerptSize: number): RetrievedMemoryItem[] {
    return Array.from({ length: count }, (_, i) => ({
      layer: "workspace" as const,
      file: `workspaces/x/MEMORY.md`,
      line: i + 1,
      date: null,
      excerpt: `${i}-${"R".repeat(excerptSize)}`,
      score: count - i, // 已按检索服务排序（分数降序）
      untrusted: false,
    }));
  }

  it("超限丢弃低分条目并如实报告丢弃数（不静默）", () => {
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster(),
      workspace: makeWorkspace(),
      retrieved: items(10, 200),
      budget: { masterCore: 16_384, workspaceCore: 24_576, retrieved: 600 },
    });
    assert.ok(result.budget.droppedRetrievedCount > 0);
    assert.ok(result.budget.retrievedBytes <= 600);
    assert.match(result.retrievedText, /另有 \d+ 条低优先级结果因预算未注入/);
    // 高分（靠前）条目保留，低分被丢弃。
    assert.ok(result.retrievedText.includes("MEMORY.md:1"));
  });

  it("单条即超预算：裁剪 excerpt 保证至少注入一条", () => {
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster(),
      workspace: makeWorkspace(),
      retrieved: items(1, 5_000),
      budget: { masterCore: 16_384, workspaceCore: 24_576, retrieved: 512 },
    });
    assert.equal(result.budget.droppedRetrievedCount, 0);
    assert.ok(result.retrievedText.includes("MEMORY.md:1"), "首条必须注入");
    assert.ok(bytes(result.retrievedText) < 5_000, "excerpt 应被裁剪");
  });

  it("预算内全部注入且不加丢弃提示", () => {
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster(),
      workspace: makeWorkspace(),
      retrieved: items(3, 50),
      budget: DEFAULT_CONTEXT_BUDGET,
    });
    assert.equal(result.budget.droppedRetrievedCount, 0);
    assert.ok(!result.retrievedText.includes("因预算未注入"));
  });
});

describe("预算裁剪确定性", () => {
  it("相同超限输入两次组装的截断结果字节相同", () => {
    const input = {
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster({ memory: "长内容：" + "数".repeat(2000) }),
      workspace: makeWorkspace({ decisions: "决".repeat(1500) }),
      retrieved: [],
      budget: { masterCore: 1000, workspaceCore: 1000, retrieved: 100 },
    };
    assert.equal(composeContext(input).text, composeContext(input).text);
  });

  it("UTF-8 多字节字符不被截断在字符中间（输出仍是合法 UTF-8）", () => {
    const result = composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster({ memory: "中".repeat(1000) }), // 每字符 3 字节
      workspace: makeWorkspace(),
      budget: { masterCore: 1001, workspaceCore: 24_576, retrieved: 16_384 },
    });
    // round-trip 编码校验：非法截断会产生替换字符 U+FFFD。
    const roundTrip = Buffer.from(result.text, "utf-8").toString("utf-8");
    assert.equal(roundTrip, result.text);
    assert.ok(!result.text.includes("�"));
  });
});
