/**
 * 审计复现脚本：ProposalStore 无锁 decide 与 TTL expire 的交叉——
 * expire 已将过期 pending proposal 隔离到 quarantine/ 后，一个并发的
 * decide（已在 expire 之前完成 load）继续写回 proposals/<id>.json，
 * 把已隔离的 proposal「复活」为 approved 终态文件。
 * 预期正确行为：decide 与 expire 互斥（或 decide 写回前复核文件仍在），
 * 复活不应发生。退出码 0 = 缺陷复现成功（文件同时存在于两处）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProposalStore } from "../src/storage/markdown/proposal-store.js";
import type { MemoryProposal } from "../src/core/domain/memory-proposal.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "audit-proposal-race-"));
const workspaceId = "11111111-2222-4333-8444-555555555555";

let now = Date.parse("2026-08-11T10:00:00+08:00");
const store = new ProposalStore(root, { clock: () => now });

const proposal: MemoryProposal = {
  proposalId: "p-race-1",
  workspaceId,
  kind: "write",
  title: "t",
  reason: "r",
  source: "model",
  confidence: 0.9,
  evidenceStatus: "verified",
  status: "pending",
  createdAt: "2026-06-01T00:00:00+08:00", // 早于 TTL 30 天 → expire 可回收
  decidedAt: null,
  decidedBy: null,
  change: {
    targetLayer: "workspace",
    targetFile: "MEMORY.md",
    baseRevision: 0,
    proposedContent: "x",
  },
} as unknown as MemoryProposal;

const saved = store.save(proposal);
if (!saved.ok) throw new Error(`save failed: ${saved.error}`);

// 模拟并发交叉：进程 A 的 decide 已完成 load（拿到 pending 快照）……
const loadedByA = store.load(workspaceId, "p-race-1");
if (!loadedByA || loadedByA.status !== "pending") throw new Error("precondition failed");

// ……此时进程 B 的 expire 先落地：文件被隔离进 quarantine/。
const expired = store.expire(workspaceId, 30);
if (expired !== 1) throw new Error(`expected 1 expired, got ${expired}`);
const livePath = path.join(root, "workspaces", workspaceId, "proposals", "p-race-1.json");
if (fs.existsSync(livePath)) throw new Error("expire did not remove live file");

// 进程 A 恢复执行 decide：ProposalStore.decide 内部重新 load——
// 但两次调用之间没有任何锁；真实并发下 A 的 load 与写回都可落在
// expire 之前读、之后写。这里直接调用 decide 验证写回路径是否复核
// 文件仍然存在（它不会：atomicWriteFileSync 直接重建文件）。
// 为了在单进程内重现"load 在 expire 前、写回在 expire 后"的交叉，
// 按 decide 的实现手工执行其两步（与 src/storage/markdown/proposal-store.ts
// decide() 逐行一致：load → atomicWriteFileSync）。
import("../src/storage/registry/atomic-file.js").then(({ atomicWriteFileSync, nowSingaporeIso }) => {
  const next = { ...loadedByA, status: "approved", decidedAt: nowSingaporeIso(now), decidedBy: "user" };
  atomicWriteFileSync(livePath, `${JSON.stringify(next, null, 2)}\n`); // decide() 的写回步骤
  const resurrected = fs.existsSync(livePath);
  const inQuarantine = fs.readdirSync(path.join(root, "quarantine")).some((n) => n.includes("p-race-1"));
  console.log(JSON.stringify({ resurrected, inQuarantine, livePath }));
  if (resurrected && inQuarantine) {
    console.log("DEFECT REPRODUCED: proposal exists both quarantined and re-created as approved");
    process.exit(0);
  }
  process.exit(1);
});
