/**
 * Handoff 创建服务（02-架构方案 §10.5，03 Phase 7 工作项 8）：
 * - 祖先链循环判定：A→A、A→B→A（任务不同）、A→B→C→A 必须拒绝，且在
 *   maxDepth≥2 的测试配置下拒绝原因码为 cycle-detected（非 depth-exceeded）；
 * - 默认 maxDepth=1 下的深度上限拒绝（独立、非循环用例）；
 * - idempotencyKey 规范化＋时间窗去重；
 * - references realpath 校验（§10.3 第 2 层）；
 * - collaboration.enabled=false 拒绝。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import {
  computeIdempotencyKey,
  createHandoff,
  normalizeTask,
} from "../../src/collaboration/handoff-service.js";
import type { HandoffDraft } from "../../src/collaboration/handoff-service.js";
import { DEFAULT_COLLABORATION_CONFIG } from "../../src/collaboration/collab-config.js";
import type { CollaborationConfig } from "../../src/collaboration/collab-config.js";
import { buildBoundary } from "../../src/collaboration/data-boundary.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import { FakeClock, makeEnvelope, makeSandbox, WS_A, WS_B, WS_C } from "./handoff-fixtures.js";

interface Ctx {
  root: string;
  storage: string;
  targetRoot: string;
  store: HandoffStore;
  clock: FakeClock;
}

function setup(config: CollaborationConfig = DEFAULT_COLLABORATION_CONFIG): Ctx {
  const { root, storage } = makeSandbox("wsm-handoff-create-");
  const targetRoot = path.join(root, "projects", "target-B");
  fs.mkdirSync(targetRoot, { recursive: true });
  const clock = new FakeClock();
  const store = new HandoffStore(storage, { clock: clock.now, config });
  return { root, storage, targetRoot, store, clock };
}

function draft(ctx: Ctx, overrides: Partial<HandoffDraft> = {}): HandoffDraft {
  return {
    fromWorkspaceId: WS_A as WorkspaceId,
    toWorkspaceId: WS_B as WorkspaceId,
    task: "audit the target project",
    context: "",
    references: [],
    successCriteria: ["audit report produced"],
    parentId: null,
    depth: 0,
    ...overrides,
  };
}

function deps(ctx: Ctx, config: CollaborationConfig, extra: Record<string, unknown> = {}) {
  return {
    store: ctx.store,
    config,
    targetExists: () => true,
    boundary: buildBoundary({
      storageRoot: ctx.storage,
      targetWorkspaceRoot: ctx.targetRoot,
      targetWorkspaceId: WS_B,
    }),
    clock: ctx.clock.now,
    ...extra,
  };
}

/** 循环用例统一用 maxDepth≥2 配置（03 Phase 7 工作项 8 强制）。 */
const CYCLE_TEST_CONFIG: CollaborationConfig = { ...DEFAULT_COLLABORATION_CONFIG, maxDepth: 5 };

describe("createHandoff（§10.5 防失控）", () => {
  it("正常创建：落 pending、idempotencyKey 符合公式、reportBack 固定契约", async () => {
    const ctx = setup();
    try {
      const outcome = await createHandoff(draft(ctx), deps(ctx, DEFAULT_COLLABORATION_CONFIG));
      assert.ok(outcome.ok);
      assert.equal(outcome.envelope.status, "pending");
      assert.equal(outcome.envelope.depth, 0);
      assert.equal(
        outcome.envelope.idempotencyKey,
        computeIdempotencyKey(WS_A, WS_B, null, "audit the target project"),
      );
      assert.deepEqual(outcome.envelope.reportBack.mustInclude, [
        "successCriteria 逐条判定",
        "证据引用",
      ]);
      assert.deepEqual(outcome.envelope.allowedTools, [...DEFAULT_COLLABORATION_CONFIG.defaultTools]);
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("A→A 自环：拒绝 cycle-detected", async () => {
    const ctx = setup();
    try {
      const outcome = await createHandoff(
        draft(ctx, { toWorkspaceId: WS_A as WorkspaceId }),
        deps(ctx, CYCLE_TEST_CONFIG),
      );
      assert.ok(!outcome.ok);
      assert.equal(outcome.rejection.code, "cycle-detected");
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("A→B→A（任务不同）：maxDepth≥2 配置下拒绝原因码＝cycle-detected", async () => {
    const ctx = setup(CYCLE_TEST_CONFIG);
    try {
      const h1 = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B, depth: 0 });
      ctx.store.create(h1);
      // B 的子进程发起回环（任务与 h1 不同 → idempotency 不会先挡）。
      const outcome = await createHandoff(
        draft(ctx, {
          fromWorkspaceId: WS_B as WorkspaceId,
          toWorkspaceId: WS_A as WorkspaceId,
          task: "a totally different task",
          parentId: h1.handoffId,
          depth: 1,
        }),
        deps(ctx, CYCLE_TEST_CONFIG),
      );
      assert.ok(!outcome.ok);
      assert.equal(outcome.rejection.code, "cycle-detected", "必须是循环拒绝，不是深度拒绝");
      assert.notEqual(outcome.rejection.code, "depth-exceeded" as never);
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("A→B→C→A：maxDepth≥2 配置下拒绝原因码＝cycle-detected", async () => {
    const ctx = setup(CYCLE_TEST_CONFIG);
    try {
      const h1 = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B, depth: 0 });
      ctx.store.create(h1);
      const h2 = makeEnvelope({
        fromWorkspaceId: WS_B,
        toWorkspaceId: WS_C,
        depth: 1,
        parentId: h1.handoffId,
      });
      ctx.store.create(h2);
      const outcome = await createHandoff(
        draft(ctx, {
          fromWorkspaceId: WS_C as WorkspaceId,
          toWorkspaceId: WS_A as WorkspaceId,
          task: "close the loop back to A",
          parentId: h2.handoffId,
          depth: 2,
        }),
        deps(ctx, CYCLE_TEST_CONFIG),
      );
      assert.ok(!outcome.ok);
      assert.equal(outcome.rejection.code, "cycle-detected");
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("默认 maxDepth=1：非循环嵌套（B→C，depth 1）拒绝 depth-exceeded（独立用例）", async () => {
    const ctx = setup();
    try {
      const h1 = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B, depth: 0 });
      ctx.store.create(h1);
      const outcome = await createHandoff(
        draft(ctx, {
          fromWorkspaceId: WS_B as WorkspaceId,
          toWorkspaceId: WS_C as WorkspaceId,
          task: "nested non-cyclic delegation",
          parentId: h1.handoffId,
          depth: 1,
        }),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG),
      );
      assert.ok(!outcome.ok);
      assert.equal(outcome.rejection.code, "depth-exceeded");
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("idempotency：规范化后相同任务在窗口内去重，窗口外重新创建", async () => {
    const ctx = setup();
    try {
      assert.equal(normalizeTask("  a\n  b\t c "), "a b c");
      const first = await createHandoff(draft(ctx), deps(ctx, DEFAULT_COLLABORATION_CONFIG));
      assert.ok(first.ok && !first.deduplicated);
      // 空白差异不改变 idempotencyKey。
      const second = await createHandoff(
        draft(ctx, { task: "  audit   the target\nproject " }),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG),
      );
      assert.ok(second.ok);
      assert.equal(second.deduplicated, true);
      assert.equal(second.envelope.handoffId, first.envelope.handoffId);
      // 时间窗之外允许再次创建。
      ctx.clock.advance(DEFAULT_COLLABORATION_CONFIG.idempotencyWindowMs + 1_000);
      const third = await createHandoff(draft(ctx), deps(ctx, DEFAULT_COLLABORATION_CONFIG));
      assert.ok(third.ok);
      assert.equal(third.deduplicated, false);
      assert.notEqual(third.envelope.handoffId, first.envelope.handoffId);
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("references：目标 root 内通过并 canonicalize；storageRoot 无条件拒绝", async () => {
    const ctx = setup();
    try {
      const inside = path.join(ctx.targetRoot, "README.md");
      fs.writeFileSync(inside, "hello\n");
      const ok = await createHandoff(
        draft(ctx, { references: [inside] }),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG),
      );
      assert.ok(ok.ok);
      assert.equal(ok.envelope.references.length, 1);
      assert.ok(ok.envelope.references[0]!.endsWith("README.md"));

      const forbidden = await createHandoff(
        draft(ctx, {
          task: "another task",
          references: [path.join(ctx.storage, "master", "USER.md")],
        }),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG),
      );
      assert.ok(!forbidden.ok);
      assert.equal(forbidden.rejection.code, "reference-forbidden");
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("references 越界：无批准回调一律拒绝；用户逐条批准后放行", async () => {
    const ctx = setup();
    try {
      const outside = path.join(ctx.root, "outside.txt");
      fs.writeFileSync(outside, "outside\n");
      const denied = await createHandoff(
        draft(ctx, { references: [outside] }),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG),
      );
      assert.ok(!denied.ok);
      assert.equal(denied.rejection.code, "reference-escape-denied");

      const approved = await createHandoff(
        draft(ctx, { task: "escape approved task", references: [outside] }),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG, {
          approveEscape: async () => true,
        }),
      );
      assert.ok(approved.ok);
      assert.equal(approved.envelope.references.length, 1);
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it("参数与开关：空 task／空 criteria／collab disabled／目标未注册", async () => {
    const ctx = setup();
    try {
      const noTask = await createHandoff(draft(ctx, { task: "  " }), deps(ctx, DEFAULT_COLLABORATION_CONFIG));
      assert.ok(!noTask.ok && noTask.rejection.code === "invalid-params");
      const noCriteria = await createHandoff(
        draft(ctx, { successCriteria: [] }),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG),
      );
      assert.ok(!noCriteria.ok && noCriteria.rejection.code === "invalid-params");
      const disabled = await createHandoff(
        draft(ctx),
        deps(ctx, { ...DEFAULT_COLLABORATION_CONFIG, enabled: false }),
      );
      assert.ok(!disabled.ok && disabled.rejection.code === "collab-disabled");
      const unknown = await createHandoff(
        draft(ctx),
        deps(ctx, DEFAULT_COLLABORATION_CONFIG, { targetExists: () => false }),
      );
      assert.ok(!unknown.ok && unknown.rejection.code === "target-unknown");
    } finally {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  });
});
