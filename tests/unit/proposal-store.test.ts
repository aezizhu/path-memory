/**
 * ProposalStore 单测（Phase 5 工作项 3，§13）：持久化、终态化审计、
 * TTL 过期移 quarantine、恶意 ID 拒绝。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { MemoryProposal } from "../../src/core/domain/memory-proposal.js";
import { nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { makeGovernanceHarness, countAuditEvents } from "./governance-harness.js";

function proposal(h: { id: string }, proposalId: string, createdAt: string): MemoryProposal {
  return {
    schemaVersion: 1,
    proposalId,
    workspaceId: h.id as MemoryProposal["workspaceId"],
    kind: "write",
    title: "t",
    change: {
      targetLayer: "workspace",
      targetFile: "MEMORY.md",
      baseRevision: 0,
      proposedContent: "x\n",
      diff: null,
    },
    reason: "r",
    source: "model",
    evidenceStatus: "unverified",
    confidence: 0.5,
    createdAt,
    status: "pending",
    decidedAt: null,
    decidedBy: null,
  };
}

describe("ProposalStore", () => {
  it("save → load 往返；decide(approved) 写审计且幂等拒绝二次终态化", () => {
    const h = makeGovernanceHarness();
    try {
      const p = proposal(h, "p-100-aa", nowSingaporeIso());
      assert.equal(h.proposals.save(p).ok, true);
      assert.equal(h.proposals.load(h.id, "p-100-aa")!.status, "pending");

      const decided = h.proposals.decide(h.id, "p-100-aa", "approved", "user");
      assert.equal(decided!.status, "approved");
      assert.equal(decided!.decidedBy, "user");
      assert.equal(countAuditEvents(h.storageRoot, "proposal-approved"), 1);
      // 已终态：不可再决。
      assert.equal(h.proposals.decide(h.id, "p-100-aa", "rejected", "user"), null);
    } finally {
      h.cleanup();
    }
  });

  it("TTL 过期：pending 超期 → 移 quarantine ＋ proposal-expired 审计", () => {
    const h = makeGovernanceHarness();
    try {
      const staleMs = Date.now() - 40 * 24 * 3_600_000;
      const stale = proposal(h, "p-old", nowSingaporeIso(staleMs));
      const fresh = proposal(h, "p-new", nowSingaporeIso());
      h.proposals.save(stale);
      h.proposals.save(fresh);

      const expired = h.proposals.expire(h.id, 30);
      assert.equal(expired, 1);
      assert.equal(h.proposals.load(h.id, "p-old"), null, "过期 proposal 已移出");
      assert.ok(h.proposals.load(h.id, "p-new"), "未过期保留");
      assert.equal(countAuditEvents(h.storageRoot, "proposal-expired"), 1);
      const quarantineDir = path.join(h.storageRoot, "quarantine");
      assert.ok(fs.readdirSync(quarantineDir).some((f) => f.includes("p-old")));
    } finally {
      h.cleanup();
    }
  });

  it("恶意 proposalId（路径注入）→ 拒绝", () => {
    const h = makeGovernanceHarness();
    try {
      const evil = proposal(h, "../../evil", nowSingaporeIso());
      const saved = h.proposals.save(evil);
      assert.equal(saved.ok, false);
      assert.equal(h.proposals.load(h.id, "../../evil"), null);
    } finally {
      h.cleanup();
    }
  });
});
