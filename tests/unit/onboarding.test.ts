/**
 * FR-03 首跑引导（01-需求文档 v1.8，02-架构方案 §6.6.1）单测：
 * - 骨架判定 helper（onboarding.ts：isMasterUserSkeleton／isWorkspaceRoleUnset／
 *   detectOnboardingNeed）；
 * - composer 引导段注入矩阵（两条件独立触发／都满足／都已设置零注入）；
 * - 引导段作为 overlay segment（kind 沿用 "core"，位于 boundaries 之前）；
 * - 引导段不挤占 protected principles（masterCore）预算，且自身不被截断。
 *
 * 纯函数测试，不触碰任何真实文件系统／真实记忆路径。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { composeContext } from "../../src/core/services/composer.js";
import type { ComposeResult } from "../../src/core/services/composer.js";
import {
  detectOnboardingNeed,
  isMasterUserSkeleton,
  isWorkspaceRoleUnset,
} from "../../src/core/services/onboarding.js";
import { DEFAULT_MASTER_CONTENT } from "../../src/core/services/master-store.js";
import type { WorkspaceMemory } from "../../src/core/domain/workspace-memory.js";
import { FIXED_WORKSPACE_ID, makeMaster, makeWorkspace } from "./composer-fixtures.js";

/** publicRole 可覆写的 workspace fixture（composer-fixtures 固定为已设置）。 */
function makeWorkspaceWithRole(publicRole: string): WorkspaceMemory {
  const base = makeWorkspace();
  return { ...base, meta: { ...base.meta, publicRole } };
}

describe("骨架判定 helper（onboarding.ts）", () => {
  it("isMasterUserSkeleton：初始骨架／空内容＝未设置，真实资料＝已设置", () => {
    assert.equal(isMasterUserSkeleton(DEFAULT_MASTER_CONTENT["USER.md"]), true);
    // 首尾空白差异不影响骨架判定。
    assert.equal(isMasterUserSkeleton(`\n${DEFAULT_MASTER_CONTENT["USER.md"]}\n\n`), true);
    assert.equal(isMasterUserSkeleton(""), true);
    assert.equal(isMasterUserSkeleton("   \n  "), true);
    assert.equal(isMasterUserSkeleton("# User\n\n称呼：Aezi；角色：硬件部署。\n"), false);
  });

  it("isWorkspaceRoleUnset：空／空白＝未定义用途，非空＝已定义", () => {
    assert.equal(isWorkspaceRoleUnset(""), true);
    assert.equal(isWorkspaceRoleUnset("   "), true);
    assert.equal(isWorkspaceRoleUnset("Hardware deployment"), false);
  });

  it("detectOnboardingNeed：两条件互相独立", () => {
    const skeletonMaster = makeMaster({ user: DEFAULT_MASTER_CONTENT["USER.md"] });
    const realMaster = makeMaster();
    const unsetWorkspace = makeWorkspaceWithRole("");
    const setWorkspace = makeWorkspace();
    assert.deepEqual(detectOnboardingNeed(skeletonMaster, unsetWorkspace), {
      master: true,
      workspace: true,
    });
    assert.deepEqual(detectOnboardingNeed(skeletonMaster, setWorkspace), {
      master: true,
      workspace: false,
    });
    assert.deepEqual(detectOnboardingNeed(realMaster, unsetWorkspace), {
      master: false,
      workspace: true,
    });
    assert.deepEqual(detectOnboardingNeed(realMaster, setWorkspace), {
      master: false,
      workspace: false,
    });
  });

  it("detectOnboardingNeed：层不可读（degraded）不触发对应条件", () => {
    assert.deepEqual(detectOnboardingNeed(null, makeWorkspaceWithRole("")), {
      master: false,
      workspace: true,
    });
    assert.deepEqual(
      detectOnboardingNeed(makeMaster({ user: DEFAULT_MASTER_CONTENT["USER.md"] }), null),
      { master: true, workspace: false },
    );
    assert.deepEqual(detectOnboardingNeed(null, null), { master: false, workspace: false });
  });
});

describe("composer 引导段注入矩阵（FR-03）", () => {
  function compose(onboarding?: { master: boolean; workspace: boolean }): ComposeResult {
    return composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster(),
      workspace: makeWorkspace(),
      retrieved: [],
      ...(onboarding !== undefined ? { onboarding } : {}),
    });
  }

  it("仅 master 未设置：只注入用户资料一条，不问工作区用途", () => {
    const result = compose({ master: true, workspace: false });
    assert.match(result.corePrefixText, /## Onboarding/);
    assert.match(result.corePrefixText, /主记忆尚未设置用户资料/);
    assert.doesNotMatch(result.corePrefixText, /当前工作区尚未定义用途/);
  });

  it("仅 workspace 未设置：只注入工作区用途一条，不问主记忆", () => {
    const result = compose({ master: false, workspace: true });
    assert.match(result.corePrefixText, /当前工作区尚未定义用途/);
    assert.doesNotMatch(result.corePrefixText, /主记忆尚未设置用户资料/);
  });

  it("都满足：两条引导齐注入，且作为 kind=core 段位于 boundaries 之前", () => {
    const result = compose({ master: true, workspace: true });
    assert.match(result.corePrefixText, /主记忆尚未设置用户资料/);
    assert.match(result.corePrefixText, /当前工作区尚未定义用途/);
    // 非抢先语义（FR-03 v1.9）：任务优先、回复末尾一句顺带；无旧抢先措辞。
    assert.match(result.corePrefixText, /首跑引导（非抢先）/);
    assert.match(result.corePrefixText, /先直接执行/);
    assert.match(result.corePrefixText, /回复末尾/);
    assert.match(result.corePrefixText, /绝不作为开场白/);
    assert.doesNotMatch(result.corePrefixText, /本回合请先/);
    assert.doesNotMatch(result.corePrefixText, /招呼用户/);
    const titles = result.overlay.segments.map((s) => s.title);
    const onboardingIndex = titles.indexOf("Onboarding");
    const boundariesIndex = titles.indexOf("Memory Boundaries");
    assert.ok(onboardingIndex >= 0, "引导必须以 overlay segment 形式存在");
    assert.ok(boundariesIndex >= 0);
    assert.equal(onboardingIndex + 1, boundariesIndex, "引导段紧邻 boundaries 之前");
    const segment = result.overlay.segments[onboardingIndex]!;
    assert.equal(segment.kind, "core");
    assert.equal(segment.untrusted, false);
    // 段正文与渲染文本一致（segment.content 为正文，渲染另加标题与来源标注）。
    assert.ok(result.corePrefixText.includes(segment.content));
    // 预算报告可见（透明），但不属于任何预算组（见预算测试）。
    assert.ok(result.budget.sections.some((s) => s.title === "Onboarding"));
    // 只注入一次。
    assert.equal(titles.filter((t) => t === "Onboarding").length, 1);
  });

  it("都已设置（或未传 onboarding）：零注入——文本、segments、预算报告均无引导", () => {
    for (const result of [compose({ master: false, workspace: false }), compose()]) {
      assert.doesNotMatch(result.corePrefixText, /## Onboarding/);
      assert.equal(
        result.overlay.segments.some((s) => s.title === "Onboarding"),
        false,
      );
      assert.equal(
        result.budget.sections.some((s) => s.title === "Onboarding"),
        false,
      );
    }
  });
});

describe("引导段与预算（FR-03：不挤占 protected principles 预算）", () => {
  // masterCore 预算刻意收紧到 protected principles 单独超限，制造最坏场景：
  // 若引导段计入 masterCore 组，可裁段会被进一步挤压、overrun 会变大。
  const tightBudget = { masterCore: 256, workspaceCore: 4096, retrieved: 1024 };
  const bigPrinciples = `# Principles\n${"绝不保存 secret。".repeat(20)}`;

  function composeTight(withOnboarding: boolean): ComposeResult {
    return composeContext({
      workspaceId: FIXED_WORKSPACE_ID,
      master: makeMaster({ principles: bigPrinciples }),
      workspace: makeWorkspace(),
      retrieved: [],
      budget: tightBudget,
      ...(withOnboarding ? { onboarding: { master: true, workspace: true } } : {}),
    });
  }

  it("注入引导前后：principles 完整保留，masterCore 占用与 overrun 逐字节相同", () => {
    const without = composeTight(false);
    const with_ = composeTight(true);
    // 预算确实处于超限状态（测试前提成立）。
    assert.ok(with_.budget.protectedOverrunBytes > 0);
    // 引导段不改变 masterCore 组的任何预算行为。
    assert.equal(with_.budget.masterCoreBytes, without.budget.masterCoreBytes);
    assert.equal(with_.budget.protectedOverrunBytes, without.budget.protectedOverrunBytes);
    // protected principles 永不因引导段被截断（overlay 段内容与预算报告双证）。
    const principlesContent = (r: ComposeResult) =>
      r.overlay.segments.find((s) => s.title === "Master: Protected Principles")!.content;
    const principlesReport = with_.budget.sections.find(
      (s) => s.title === "Master: Protected Principles",
    )!;
    assert.equal(principlesReport.truncatedBytes, 0);
    assert.equal(principlesContent(with_), principlesContent(without));
    assert.equal(principlesContent(with_), bigPrinciples);
  });

  it("引导段自身不被截断：正文完整、truncatedBytes 恒 0", () => {
    const result = composeTight(true);
    const report = result.budget.sections.find((s) => s.title === "Onboarding")!;
    assert.equal(report.truncatedBytes, 0);
    assert.match(result.corePrefixText, /红线：不得因引导拒绝、拖延或打断任何正常任务/);
    // 引导字节不计入 masterCore/workspaceCore/retrieved 任何一组。
    assert.ok(report.bytes > 0);
    const groupsTotal =
      result.budget.masterCoreBytes + result.budget.workspaceCoreBytes + result.budget.retrievedBytes;
    const sectionsTotal = result.budget.sections.reduce((sum, s) => sum + s.bytes, 0);
    // sections 报告含引导与 boundaries（组外段），组占用不含——差值必然 ≥ 引导段字节。
    assert.ok(sectionsTotal - groupsTotal >= report.bytes);
  });
});
