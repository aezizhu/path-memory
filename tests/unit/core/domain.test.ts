/** 领域类型单测（Phase 2 工作项 1：schema 形状与语义辅助函数）。 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  asWorkspaceId,
  isValidRevision,
  toPublicAgentProfile,
  isProposalTerminal,
  isHandoffTerminal,
  isLegalHandoffTransition,
  HANDOFF_SCHEMA_VERSION,
  MASTER_FILES,
  WORKSPACE_FILES,
  type WorkspaceIdentity,
  type HandoffEnvelope,
  type HandoffStatus,
} from "../../../src/core/domain/index.js";

describe("ids", () => {
  it("asWorkspaceId accepts UUID and rejects non-UUID (basename 永不作身份)", () => {
    assert.ok(asWorkspaceId("3f2b8c1e-9d4a-4f6b-8a2c-1e5d7f9b3a6c"));
    assert.equal(asWorkspaceId("my-project"), null);
    assert.equal(asWorkspaceId(""), null);
    assert.equal(asWorkspaceId("/Users/aezi/Desktop/proj"), null);
  });

  it("isValidRevision requires non-negative integers", () => {
    assert.equal(isValidRevision(0), true);
    assert.equal(isValidRevision(42), true);
    assert.equal(isValidRevision(-1), false);
    assert.equal(isValidRevision(1.5), false);
    assert.equal(isValidRevision("42"), false);
  });
});

describe("workspace identity projection (§6.3)", () => {
  const identity: WorkspaceIdentity = {
    canonicalPath: "/Users/aezi/Desktop/proj",
    aliases: ["/Users/aezi/old-proj"],
    fsIdentity: { device: 1, inode: 12345 },
    gitIdentity: null,
    agentName: "board-agent",
    sourceRevision: 12,
    displayName: "Board Agent",
    publicRole: "Hardware deployment",
    createdAt: "2026-08-11T16:00:00+08:00",
    lastSeenAt: "2026-08-11T16:00:00+08:00",
    state: "active",
  };

  it("public profile contains exactly the FR-12 public fields", () => {
    const profile = toPublicAgentProfile("uuid-a", identity);
    assert.deepEqual(profile, {
      workspaceId: "uuid-a",
      agentName: "board-agent",
      displayName: "Board Agent",
      publicRole: "Hardware deployment",
      state: "active",
      createdAt: "2026-08-11T16:00:00+08:00",
      lastSeenAt: "2026-08-11T16:00:00+08:00",
    });
    // canonicalPath／aliases 绝不进入公开投影
    const keys = Object.keys(profile);
    assert.ok(!keys.includes("canonicalPath"));
    assert.ok(!keys.includes("aliases"));
    assert.ok(!keys.includes("fsIdentity"));
  });
});

describe("layer file sets (§6.4/§6.5)", () => {
  it("master has exactly the four v1.7 files", () => {
    assert.deepEqual(
      [...MASTER_FILES],
      ["BASE_IDENTITY.md", "USER.md", "PRINCIPLES.md", "MEMORY.md"],
    );
  });

  it("workspace has exactly the three content files", () => {
    assert.deepEqual([...WORKSPACE_FILES], ["IDENTITY.md", "MEMORY.md", "DECISIONS.md"]);
  });
});

describe("proposal status", () => {
  it("only pending is non-terminal", () => {
    assert.equal(isProposalTerminal("pending"), false);
    assert.equal(isProposalTerminal("approved"), true);
    assert.equal(isProposalTerminal("rejected"), true);
    assert.equal(isProposalTerminal("expired"), true);
  });
});

describe("handoff envelope (§10.2 v1.7 schema)", () => {
  it("envelope literal matches the spec field set exactly", () => {
    // 与 02-架构方案 §10.2 JSON 示例逐字段对应；多字段或少字段都会
    // 在编译期（excess property check）或本断言失败。
    const envelope: HandoffEnvelope = {
      schemaVersion: HANDOFF_SCHEMA_VERSION,
      handoffId: "5c2f0e9a-1b3d-4c5e-8f7a-2d4b6e8a0c1e",
      parentId: null,
      depth: 0,
      idempotencyKey: "sha256:abc",
      fromWorkspaceId: asWorkspaceId("3f2b8c1e-9d4a-4f6b-8a2c-1e5d7f9b3a6c")!,
      toWorkspaceId: asWorkspaceId("9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d")!,
      createdAt: "2026-08-11T16:00:00+08:00",
      task: "audit configs",
      context: "最小必要摘要",
      references: [],
      successCriteria: ["report every drifted key"],
      allowedTools: ["read", "grep", "find", "ls"],
      writeGrant: null,
      reportBack: { format: "summary", mustInclude: ["successCriteria 逐条判定", "证据引用"] },
      privacy: "private",
      timeoutMs: 1_800_000,
      executor: null,
      status: "pending",
      statusReason: null,
      result: null,
    };
    const expectedKeys = [
      "schemaVersion",
      "handoffId",
      "parentId",
      "depth",
      "idempotencyKey",
      "fromWorkspaceId",
      "toWorkspaceId",
      "createdAt",
      "task",
      "context",
      "references",
      "successCriteria",
      "allowedTools",
      "writeGrant",
      "reportBack",
      "privacy",
      "timeoutMs",
      "executor",
      "status",
      "statusReason",
      "result",
    ];
    assert.deepEqual(Object.keys(envelope), expectedKeys);
  });

  it("terminal statuses are exactly completed/failed/cancelled", () => {
    const terminal: HandoffStatus[] = ["completed", "failed", "cancelled"];
    for (const status of terminal) assert.equal(isHandoffTerminal(status), true);
    for (const status of ["pending", "accepted", "running"] as HandoffStatus[]) {
      assert.equal(isHandoffTerminal(status), false);
    }
  });

  it("transition table matches §10.6 (no self-loops, no resurrection)", () => {
    assert.equal(isLegalHandoffTransition("pending", "accepted"), true);
    assert.equal(isLegalHandoffTransition("pending", "cancelled"), true);
    assert.equal(isLegalHandoffTransition("accepted", "running"), true);
    assert.equal(isLegalHandoffTransition("accepted", "failed"), true); // target-unavailable / spawn-error
    assert.equal(isLegalHandoffTransition("running", "completed"), true);
    assert.equal(isLegalHandoffTransition("running", "failed"), true);
    assert.equal(isLegalHandoffTransition("running", "cancelled"), true); // user-abort
    // 非法：跳过 accepted、终态复活、pending 直接 running
    assert.equal(isLegalHandoffTransition("pending", "running"), false);
    assert.equal(isLegalHandoffTransition("pending", "completed"), false);
    assert.equal(isLegalHandoffTransition("completed", "running"), false);
    assert.equal(isLegalHandoffTransition("failed", "pending"), false);
    assert.equal(isLegalHandoffTransition("cancelled", "accepted"), false);
  });
});
