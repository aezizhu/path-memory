/**
 * Proposal 持久化（02-架构方案 §6.5 proposals/／§13，03-完整开发计划
 * Phase 5 工作项 3／4／13）。
 *
 * - proposal 落 `workspaces/<uuid>/proposals/<proposalId>.json`（0600）；
 * - 模型自主学习只写 proposal，不直接写长期事实；
 * - 批准／拒绝均写审计；批准主体只能是用户（decidedBy: "user"）；
 * - TTL（默认 30 天）：过期 pending proposal 移入 quarantine/ 并写审计。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { WorkspaceId } from "../../core/domain/ids.js";
import { asWorkspaceId } from "../../core/domain/ids.js";
import type { MemoryProposal, ProposalStatus } from "../../core/domain/memory-proposal.js";
import { memoryLayout } from "./memory-layout.js";
import type { MemoryLayout } from "./memory-layout.js";
import { registryLayout } from "../registry/registry-paths.js";
import { appendAuditLineSync, atomicWriteFileSync, nowSingaporeIso } from "../registry/atomic-file.js";
import { QuarantineStore } from "../quarantine.js";

export const DEFAULT_PROPOSAL_TTL_DAYS = 30;

const PROPOSAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function newProposalId(epochMs: number): string {
  return `p-${epochMs}-${crypto.randomBytes(4).toString("hex")}`;
}

export class ProposalStore {
  readonly layout: MemoryLayout;
  private readonly auditDir: string;
  private readonly quarantine: QuarantineStore;
  private readonly clock: () => number;

  constructor(storageRoot: string, options: { readonly clock?: () => number } = {}) {
    this.layout = memoryLayout(storageRoot);
    this.auditDir = registryLayout(storageRoot).auditDir;
    this.clock = options.clock ?? Date.now;
    this.quarantine = new QuarantineStore(storageRoot, { clock: this.clock });
  }

  /** proposalId 白名单校验（拒绝路径注入，§11.2）。 */
  private proposalPath(workspaceId: WorkspaceId, proposalId: string): string | null {
    if (!asWorkspaceId(workspaceId)) return null;
    if (!PROPOSAL_ID_PATTERN.test(proposalId)) return null;
    return path.join(this.layout.workspaceProposalsDir(workspaceId), `${proposalId}.json`);
  }

  save(proposal: MemoryProposal): { readonly ok: boolean; readonly error: string | null } {
    const filePath = this.proposalPath(proposal.workspaceId, proposal.proposalId);
    if (!filePath) {
      return { ok: false, error: `invalid workspaceId/proposalId: ${proposal.workspaceId}/${proposal.proposalId}` };
    }
    const epochMs = this.clock();
    try {
      atomicWriteFileSync(filePath, `${JSON.stringify(proposal, null, 2)}\n`);
    } catch (error) {
      return { ok: false, error: String(error) };
    }
    appendAuditLineSync(
      this.auditDir,
      {
        event: "proposal-saved",
        workspaceId: proposal.workspaceId,
        proposalId: proposal.proposalId,
        kind: proposal.kind,
        status: proposal.status,
        source: proposal.source,
        evidenceStatus: proposal.evidenceStatus,
        confidence: proposal.confidence,
      },
      epochMs,
    );
    return { ok: true, error: null };
  }

  load(workspaceId: WorkspaceId, proposalId: string): MemoryProposal | null {
    const filePath = this.proposalPath(workspaceId, proposalId);
    if (!filePath) return null;
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as MemoryProposal;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.proposalId !== "string" ||
        typeof parsed.kind !== "string" ||
        typeof parsed.change !== "object"
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  list(workspaceId: WorkspaceId, filter: { readonly status?: ProposalStatus } = {}): MemoryProposal[] {
    if (!asWorkspaceId(workspaceId)) return [];
    let names: string[];
    try {
      names = fs.readdirSync(this.layout.workspaceProposalsDir(workspaceId));
    } catch {
      return [];
    }
    const proposals: MemoryProposal[] = [];
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const proposal = this.load(workspaceId, name.slice(0, -5));
      if (!proposal) continue;
      if (filter.status !== undefined && proposal.status !== filter.status) continue;
      proposals.push(proposal);
    }
    return proposals;
  }

  /**
   * 终态化（approved／rejected）。批准主体只能是用户——本方法由
   * GovernanceService 在取得 ConfirmationPort approved 之后调用。
   */
  decide(
    workspaceId: WorkspaceId,
    proposalId: string,
    status: "approved" | "rejected",
    decidedBy: "user",
  ): MemoryProposal | null {
    const current = this.load(workspaceId, proposalId);
    if (!current || current.status !== "pending") return null;
    const epochMs = this.clock();
    const next: MemoryProposal = {
      ...current,
      status,
      decidedAt: nowSingaporeIso(epochMs),
      decidedBy,
    };
    const filePath = this.proposalPath(workspaceId, proposalId)!;
    atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`);
    appendAuditLineSync(
      this.auditDir,
      { event: `proposal-${status}`, workspaceId, proposalId, decidedBy },
      epochMs,
    );
    return next;
  }

  /**
   * TTL 过期（§13）：pending 且 createdAt 早于 ttlDays 的 proposal
   * 移入 quarantine/ 并写审计。返回过期条数。
   */
  expire(workspaceId: WorkspaceId, ttlDays: number = DEFAULT_PROPOSAL_TTL_DAYS): number {
    const nowMs = this.clock();
    const cutoffMs = nowMs - ttlDays * 24 * 3_600_000;
    let expired = 0;
    for (const proposal of this.list(workspaceId, { status: "pending" })) {
      const createdMs = Date.parse(proposal.createdAt);
      if (Number.isNaN(createdMs) || createdMs >= cutoffMs) continue;
      const filePath = this.proposalPath(workspaceId, proposal.proposalId)!;
      this.quarantine.quarantineFile(filePath, `proposal-expired(ttl=${ttlDays}d)`);
      appendAuditLineSync(
        this.auditDir,
        { event: "proposal-expired", workspaceId, proposalId: proposal.proposalId, ttlDays },
        nowMs,
      );
      expired += 1;
    }
    return expired;
  }
}
