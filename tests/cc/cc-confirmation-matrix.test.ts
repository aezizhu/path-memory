/**
 * CC 版 ConfirmationPort fail-closed 契约矩阵（CC-3；对位 Pi 侧
 * tests/unit/confirmation-matrix.test.ts）。
 *
 * CcConfirmation 的批准凭据是 gate token（PreToolUse ask 签发）：
 * - 无 gate 事实（hook／statusline 进程）／无 token／过期 →
 *   denied("non-interactive")——用户删 hook 也 fail closed；
 * - 有效 token → approved，且跨进程单次使用（文件被原子认领删除）；
 * - 同一工具调用内的多段确认共享一次批准（accept 的 grant＋accept）；
 * - scanner-override／approve-reference-escape 恒 denied 且不消费 token
 *   （CC 工具面无执行中嵌套确认，标注限制）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfirmableAction } from "../../src/core/ports/index.js";
import { CcConfirmation } from "../../src/adapters/claude-code/cc-ports.js";
import {
  CC_GATE_TTL_MS,
  consumeGateToken,
  issueGateToken,
} from "../../src/adapters/claude-code/gate-token.js";

const ALL_ACTIONS: ConfirmableAction[] = [
  "write-master",
  "overwrite",
  "delete",
  "forget-workspace",
  "restore",
  "export",
  "promote",
  "accept-handoff",
  "grant-handoff-write",
  "approve-reference-escape",
  "scanner-override",
  "rebind",
];

/** 执行中确实会经 CcConfirmation 走 token 面的动作（嵌套确认除外）。 */
const TOKEN_ELIGIBLE_ACTIONS = ALL_ACTIONS.filter(
  (action) => action !== "scanner-override" && action !== "approve-reference-escape",
);

const TOOL_INPUT: Record<string, unknown> = { action: "promote", proposalId: "p-1" };

function tmpRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `path-memory-ccconf-${label}-`));
}

function request(action: ConfirmableAction) {
  return { action, title: `t:${action}`, detail: "d", diff: null };
}

describe("CcConfirmation × 全部高危操作矩阵", () => {
  it("无 gate 事实（hook／statusline 进程）：恒 denied(non-interactive)", async () => {
    for (const action of ALL_ACTIONS) {
      const confirmation = new CcConfirmation(null);
      const decision = await confirmation.confirm(request(action));
      assert.notEqual(decision.outcome, "approved", action);
      assert.equal(decision.outcome, "denied");
    }
  });

  it("有 gate 事实但无 token：denied(non-interactive)（用户删 hook 也 fail closed）", async () => {
    const root = tmpRoot("no-token");
    for (const action of ALL_ACTIONS) {
      const confirmation = new CcConfirmation({ storageRoot: root, toolInput: TOOL_INPUT });
      const decision = await confirmation.confirm(request(action));
      assert.equal(decision.outcome, "denied", action);
      if (decision.outcome === "denied" && action !== "scanner-override" && action !== "approve-reference-escape") {
        assert.equal(decision.reason, "non-interactive", action);
      }
    }
  });

  it("有效 token：token 面动作 approved；跨进程（实例）单次使用", async () => {
    for (const action of TOKEN_ELIGIBLE_ACTIONS) {
      const root = tmpRoot(`ok-${action}`);
      issueGateToken(root, "sess", TOOL_INPUT, action);
      const first = new CcConfirmation({ storageRoot: root, toolInput: TOOL_INPUT });
      assert.deepEqual(await first.confirm(request(action)), { outcome: "approved" }, action);
      // 新实例（＝新进程）同输入再确认：token 已被消费 → denied。
      const second = new CcConfirmation({ storageRoot: root, toolInput: TOOL_INPUT });
      const decision = await second.confirm(request(action));
      assert.equal(decision.outcome, "denied", `${action} single-use`);
    }
  });

  it("同一调用内多段确认共享一次批准（accept 的 grant＋accept 场景）", async () => {
    const root = tmpRoot("multi");
    issueGateToken(root, "sess", TOOL_INPUT, "accept-handoff");
    const confirmation = new CcConfirmation({ storageRoot: root, toolInput: TOOL_INPUT });
    assert.deepEqual(await confirmation.confirm(request("grant-handoff-write")), { outcome: "approved" });
    assert.deepEqual(await confirmation.confirm(request("accept-handoff")), { outcome: "approved" });
    // 嵌套确认仍恒 denied——即使实例已 armed。
    const nested = await confirmation.confirm(request("scanner-override"));
    assert.equal(nested.outcome, "denied");
  });

  it("scanner-override／approve-reference-escape：有 token 也 denied 且不消费", async () => {
    const root = tmpRoot("nested");
    issueGateToken(root, "sess", TOOL_INPUT, "promote");
    for (const action of ["scanner-override", "approve-reference-escape"] as const) {
      const confirmation = new CcConfirmation({ storageRoot: root, toolInput: TOOL_INPUT });
      const decision = await confirmation.confirm(request(action));
      assert.equal(decision.outcome, "denied", action);
      if (decision.outcome === "denied") {
        assert.ok(
          decision.reason.includes("cc-mid-flight-confirmation-unsupported"),
          `limitation annotated: ${decision.reason}`,
        );
      }
    }
    // token 未被嵌套确认误消费。
    assert.equal(consumeGateToken(root, TOOL_INPUT).consumed, true);
  });

  it("输入失配（篡改参数）：token 不匹配 → denied", async () => {
    const root = tmpRoot("tamper");
    issueGateToken(root, "sess", TOOL_INPUT, "promote");
    const confirmation = new CcConfirmation({
      storageRoot: root,
      toolInput: { ...TOOL_INPUT, proposalId: "p-2" },
    });
    const decision = await confirmation.confirm(request("promote"));
    assert.equal(decision.outcome, "denied");
    // 原输入的 token 完好。
    assert.equal(consumeGateToken(root, TOOL_INPUT).consumed, true);
  });

  it("过期 token：denied(non-interactive)", async () => {
    const root = tmpRoot("expired");
    issueGateToken(root, "sess", TOOL_INPUT, "promote", Date.now() - CC_GATE_TTL_MS - 1_000);
    const confirmation = new CcConfirmation({ storageRoot: root, toolInput: TOOL_INPUT });
    const decision = await confirmation.confirm(request("promote"));
    assert.equal(decision.outcome, "denied");
    if (decision.outcome === "denied") assert.equal(decision.reason, "non-interactive");
  });
});
