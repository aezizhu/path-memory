/**
 * ConfirmationPort fail-closed 契约矩阵（Phase 5 工作项 10）：
 * 四模式（tui／rpc／print／json）× 全部高危操作，以 fake host adapter 判定：
 * - tui／rpc：按用户应答 approve／deny；
 * - print／json：绝不 approved——denied(non-interactive) 或转 proposal；
 * - handoff-child：恒 fail closed（附加行）；
 * - 异常路径按 denied 处理（拒绝是安全默认值）。
 * 真实四模式行为在 Phase 6 以 Pi 原生适配复验。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ConfirmableAction, HostMode } from "../../src/core/ports/index.js";
import { modeSupportsConfirmation } from "../../src/core/ports/index.js";
import { FakeHostContext, FakeConfirmation } from "./fake-host-adapter.js";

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

const INTERACTIVE_MODES: HostMode[] = ["tui", "rpc"];
const NON_INTERACTIVE_MODES: HostMode[] = ["print", "json"];

function request(action: ConfirmableAction) {
  return { action, title: `t:${action}`, detail: "d", diff: null };
}

describe("四模式 × 高危操作矩阵", () => {
  for (const mode of INTERACTIVE_MODES) {
    it(`${mode}：用户 approve → approved；用户 deny → denied`, async () => {
      for (const action of ALL_ACTIONS) {
        const host = new FakeHostContext({ mode });
        assert.equal(modeSupportsConfirmation(mode), true);

        const approving = new FakeConfirmation(host, ["approve"]);
        const approved = await approving.confirm(request(action));
        assert.equal(approved.outcome, "approved", `${mode}/${action} approve`);

        const denying = new FakeConfirmation(host, ["deny"]);
        const denied = await denying.confirm(request(action));
        assert.equal(denied.outcome, "denied", `${mode}/${action} deny`);
      }
    });
  }

  for (const mode of NON_INTERACTIVE_MODES) {
    it(`${mode}：绝不 approved（即使应答脚本是 approve）`, async () => {
      for (const action of ALL_ACTIONS) {
        const host = new FakeHostContext({ mode });
        assert.equal(modeSupportsConfirmation(mode), false);
        // 恶意脚本注入 approve 也不得生效——非交互路径根本不读应答。
        const confirmation = new FakeConfirmation(host, ["approve"]);
        const decision = await confirmation.confirm(request(action));
        assert.notEqual(decision.outcome, "approved", `${mode}/${action} 必须 fail closed`);
        assert.equal(decision.outcome, "denied");
        if (decision.outcome === "denied") assert.equal(decision.reason, "non-interactive");
      }
    });

    it(`${mode}：替代路径＝转 proposal（仍非 approved）`, async () => {
      const host = new FakeHostContext({ mode });
      const confirmation = new FakeConfirmation(host, ["approve"]);
      confirmation.nonInteractiveBehavior = "proposal";
      for (const action of ALL_ACTIONS) {
        const decision = await confirmation.confirm(request(action));
        assert.equal(decision.outcome, "proposal-created", `${mode}/${action}`);
      }
    });
  }

  it("handoff-child：恒 fail closed", async () => {
    const host = new FakeHostContext({ mode: "handoff-child" });
    for (const action of ALL_ACTIONS) {
      const confirmation = new FakeConfirmation(host, ["approve"]);
      const decision = await confirmation.confirm(request(action));
      assert.notEqual(decision.outcome, "approved", `handoff-child/${action}`);
    }
  });

  it("交互模式无应答脚本时默认 approve 仅限 fake（契约注记）；deny 是异常路径安全值", async () => {
    // 异常路径（应答缺失/超时）在真实实现按 denied 处理；fake 的默认
    // approve 只是测试便利。此处固定断言 deny 脚本优先生效，防契约漂移。
    const host = new FakeHostContext({ mode: "tui" });
    const confirmation = new FakeConfirmation(host, ["deny", "deny"]);
    const first = await confirmation.confirm(request("write-master"));
    const second = await confirmation.confirm(request("delete"));
    assert.equal(first.outcome, "denied");
    assert.equal(second.outcome, "denied");
  });
});
