/**
 * Policy Engine 单测（Phase 5 工作项 2／3，§6.8 政策表，FR-30）：
 * - 三类合法写入意图＋model-autonomous 的判定；
 * - 受信系统事件封闭枚举的按事件类型写入范围限定；
 * - 覆盖／删除的确认＋备份要求与非交互 fail closed。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { authorizeWrite } from "../../src/core/policy/policy-engine.js";
import { trustedEventAllowsContentWrite } from "../../src/core/policy/write-intent.js";
import type { TrustedSystemEvent } from "../../src/core/policy/write-intent.js";

const WS_TARGET = { layer: "workspace", file: "MEMORY.md" } as const;
const MASTER_TARGET = { layer: "master", file: "MEMORY.md" } as const;

describe("写入意图三类（§6.8）", () => {
  it("explicit-user-request → workspace append 直接放行", () => {
    const decision = authorizeWrite({
      target: WS_TARGET,
      intent: { kind: "explicit-user-request", reason: "用户明确要求记住" },
      mutation: "append",
      mode: "tui",
    });
    assert.equal(decision.decision, "allow");
  });

  it("explicit-user-request → master 写必须确认（含备份）", () => {
    const decision = authorizeWrite({
      target: MASTER_TARGET,
      intent: { kind: "explicit-user-request", reason: "记到主层" },
      mutation: "append",
      mode: "tui",
    });
    assert.equal(decision.decision, "requires-confirmation");
    if (decision.decision === "requires-confirmation") {
      assert.equal(decision.action, "write-master");
      assert.equal(decision.backupRequired, true);
    }
  });

  it("approved-proposal → 放行（确认已在批准环节完成）；覆盖类强制备份", () => {
    const decision = authorizeWrite({
      target: MASTER_TARGET,
      intent: { kind: "approved-proposal", proposalId: "p-1" },
      mutation: "overwrite",
      mode: "json",
    });
    assert.equal(decision.decision, "allow");
    if (decision.decision === "allow") assert.equal(decision.backupRequired, true);
  });

  it("model-autonomous → 长期层只落 proposal（工作项 3）", () => {
    for (const target of [WS_TARGET, MASTER_TARGET] as const) {
      const decision = authorizeWrite({
        target,
        intent: { kind: "model-autonomous", reason: "自动学习" },
        mutation: "append",
        mode: "tui",
      });
      assert.equal(decision.decision, "proposal-only");
    }
  });

  it("model-autonomous → daily／proposal 层允许（scanner 门禁另行执法）", () => {
    for (const layer of ["workspace-daily", "workspace-proposal"] as const) {
      const decision = authorizeWrite({
        target: { layer },
        intent: { kind: "model-autonomous", reason: "过程记录" },
        mutation: "append",
        mode: "json",
      });
      assert.equal(decision.decision, "allow");
    }
  });

  it("workspace 覆盖／删除：交互模式需确认＋备份；非交互 deny", () => {
    for (const mutation of ["overwrite", "delete"] as const) {
      const tui = authorizeWrite({
        target: WS_TARGET,
        intent: { kind: "explicit-user-request", reason: "改写" },
        mutation,
        mode: "tui",
      });
      assert.equal(tui.decision, "requires-confirmation");
      if (tui.decision === "requires-confirmation") assert.equal(tui.backupRequired, true);

      const json = authorizeWrite({
        target: WS_TARGET,
        intent: { kind: "explicit-user-request", reason: "改写" },
        mutation,
        mode: "json",
      });
      assert.equal(json.decision, "deny");
    }
  });
});

describe("受信系统事件封闭枚举（FR-30）", () => {
  const validImport: TrustedSystemEvent = {
    type: "migration-import",
    mappingConfirmedByUser: true,
    stagedAndValidated: true,
    sourceRef: "legacy/MEMORY.md#L10",
    itemHash: "sha256:abc",
  };

  it("migration-import（确认映射＋staging 校验＋来源 hash）→ 允许写内容正文", () => {
    assert.equal(trustedEventAllowsContentWrite(validImport), true);
    const decision = authorizeWrite({
      target: MASTER_TARGET,
      intent: { kind: "trusted-system-event", event: validImport },
      mutation: "append",
      mode: "json",
    });
    assert.equal(decision.decision, "allow");
  });

  it("migration-import 缺确认映射／staging／hash → deny（落 quarantine/proposal）", () => {
    const invalids: TrustedSystemEvent[] = [
      { ...validImport, mappingConfirmedByUser: false },
      { ...validImport, stagedAndValidated: false },
      { ...validImport, sourceRef: "" },
      { ...validImport, itemHash: "md5:nope" },
    ];
    for (const event of invalids) {
      assert.equal(trustedEventAllowsContentWrite(event), false);
      const decision = authorizeWrite({
        target: MASTER_TARGET,
        intent: { kind: "trusted-system-event", event },
        mutation: "append",
        mode: "json",
      });
      assert.equal(decision.decision, "deny");
    }
  });

  it("handoff-state-transition／system-recovery → 内容正文写入一律 deny（仅结构化元数据）", () => {
    const events: TrustedSystemEvent[] = [
      { type: "handoff-state-transition", handoffId: "h-1" },
      { type: "system-recovery", recoveryKind: "manifest-rebuild" },
      { type: "system-recovery", recoveryKind: "external-edit" },
    ];
    for (const event of events) {
      for (const target of [WS_TARGET, MASTER_TARGET] as const) {
        const decision = authorizeWrite({
          target,
          intent: { kind: "trusted-system-event", event },
          mutation: "append",
          mode: "tui",
        });
        assert.equal(decision.decision, "deny", `${event.type} → ${target.layer} 必须 deny`);
        if (decision.decision === "deny") assert.match(decision.reason, /结构化元数据|quarantine/);
      }
    }
  });

  it("handoff 结果摘要走 daily／proposal 层 → 允许", () => {
    const decision = authorizeWrite({
      target: { layer: "workspace-daily" },
      intent: {
        kind: "trusted-system-event",
        event: { type: "handoff-state-transition", handoffId: "h-1" },
      },
      mutation: "append",
      mode: "json",
    });
    assert.equal(decision.decision, "allow");
  });
});
