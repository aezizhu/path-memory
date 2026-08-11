/**
 * 对抗验证 repro：sweep() 第 1 段（索引修正）仅持全局锁 HANDOFFS_LOCK_KEY，
 * 与 transition()/renewLease() 的 per-handoff 锁不相斥。
 *
 * Proof A：外部持有 handoff:<id> 锁（模拟另一进程正在 transition/renewLease
 *          的锁内区间），sweep() 不阻塞、照样 rename 该 envelope。
 * Proof B：把 renewLease 的两个内部步骤（locate → writeEnvelope 原路径写回，
 *          handoff-store.ts:521/527 的逐行等价操作）与 sweep 的 rename 交错，
 *          得到同一 handoffId 双副本（pending/ + running/，均 status=running），
 *          countRunning()==2；随后真实 transition(completed) 落 terminal，
 *          真实 sweep() 孤儿回收幽灵副本 → failed(orphaned) rename 覆盖
 *          terminal 中已 completed 的 envelope，result 丢失。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HandoffStore } from "../src/collaboration/handoff-store.js";
import { handoffLockKey } from "../src/collaboration/handoff-paths.js";
import { AtomicLockCoordinator } from "../src/storage/locks/atomic-lock-coordinator.js";
import { registryLayout } from "../src/storage/registry/registry-paths.js";
import { atomicWriteFileSync } from "../src/storage/registry/atomic-file.js";

const evidence: Record<string, unknown> = {};
function assert(cond: boolean, label: string): void {
  evidence[label] = cond ? "PASS" : "FAIL";
  if (!cond) {
    console.error(JSON.stringify({ evidence, verdict: `ASSERT FAILED: ${label}` }, null, 2));
    process.exit(1);
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-race-"));
const id = "hx-race-0001";
const now = Date.now();

function envelope(status: string, leaseExpiresAt: string) {
  return {
    schemaVersion: 1,
    handoffId: id,
    parentId: null,
    depth: 0,
    idempotencyKey: "sha256:test",
    fromWorkspaceId: "ws-from",
    toWorkspaceId: "ws-to",
    createdAt: new Date(now).toISOString(),
    task: "t",
    context: "c",
    references: [],
    successCriteria: [],
    allowedTools: [],
    writeGrant: null,
    reportBack: { format: "summary", mustInclude: [] },
    privacy: "private",
    timeoutMs: 1000,
    executor: { pid: 999999, host: os.hostname(), startedAt: new Date(now).toISOString(), leaseExpiresAt },
    status,
    statusReason: null,
    result: null,
  };
}

const store = new HandoffStore(root, {
  lockWaitMs: 3000,
  isPidAlive: () => false, // owner 已死（孤儿回收路径）
});
const pendingPath = store.layout.envelopePath("pending", id);
const runningPath = store.layout.envelopePath("running", id);
const terminalPath = store.layout.envelopePath("terminal", id);

// 预置状态：崩溃残留（sweep 存在的理由）——pending/ 里躺着 status=running 的 envelope。
fs.mkdirSync(path.dirname(pendingPath), { recursive: true, mode: 0o700 });
const staleLease = new Date(now - 60_000).toISOString();
atomicWriteFileSync(pendingPath, JSON.stringify(envelope("running", staleLease), null, 2) + "\n");

// ---- Proof A：持 per-handoff 锁时 sweep 是否被挡住？----
const coordinator = new AtomicLockCoordinator(registryLayout(root).locksDbPath);
const lease = coordinator.tryAcquire(handoffLockKey(id), { staleMs: 30_000 });
assert(lease !== null, "A0-acquired-per-handoff-lock");

const t0 = Date.now();
// 只验证第 1 段：孤儿回收段会因 transition 抢同一把锁而超时，这里先给足新 lease 避开。
// （用 fresh lease 让第 2 段跳过，聚焦索引修正段。）
atomicWriteFileSync(pendingPath, JSON.stringify(envelope("running", new Date(now + 3_600_000).toISOString()), null, 2) + "\n");
const report = store.sweep();
const elapsed = Date.now() - t0;
assert(report.repairedIndex.includes(id), "A1-sweep-renamed-envelope-while-per-handoff-lock-held");
assert(elapsed < 2500, "A2-sweep-did-not-block-on-per-handoff-lock");
assert(fs.existsSync(runningPath) && !fs.existsSync(pendingPath), "A3-file-moved-pending-to-running");
evidence["A-elapsed-ms"] = elapsed;
lease!.release();

// ---- Proof B：完整连锁（renewLease 内部两步逐行等价交错）----
// 复位到崩溃残留态：pending/ 里 status=running、lease 已过期。
fs.rmSync(runningPath, { force: true });
atomicWriteFileSync(pendingPath, JSON.stringify(envelope("running", staleLease), null, 2) + "\n");

// B1：renewLease 前半（handoff-store.ts:521 locate）——持 per-handoff 锁，定位到 pending/ 副本。
const lease2 = coordinator.tryAcquire(handoffLockKey(id), { staleMs: 30_000 });
assert(lease2 !== null, "B0-renewLease-lock-held");
const locatedPath = pendingPath; // locate() 按 pending→running→terminal 顺序命中 pending/
const locatedEnvelope = JSON.parse(fs.readFileSync(locatedPath, "utf-8"));
assert(locatedEnvelope.status === "running", "B1-renewLease-located-running-in-pending");

// B2：sweep 索引修正段交错进来（仅持全局锁，Proof A 已证不与 lease2 相斥）：
//     手工执行 sweep:465-469 的等价 rename（避免孤儿回收段吃掉锁语义之外的变量）。
fs.mkdirSync(path.dirname(runningPath), { recursive: true, mode: 0o700 });
fs.renameSync(pendingPath, runningPath);

// B3：renewLease 后半（handoff-store.ts:527 writeEnvelope 到 located.filePath）——
//     atomicWriteFileSync 在旧路径重建文件。
atomicWriteFileSync(
  locatedPath,
  JSON.stringify({ ...locatedEnvelope, executor: { ...locatedEnvelope.executor, leaseExpiresAt: staleLease } }, null, 2) + "\n",
);
lease2!.release();

// 双副本断言：同一 handoffId 同时存在于 pending/ 与 running/，均 status=running。
assert(fs.existsSync(pendingPath) && fs.existsSync(runningPath), "B4-duplicate-envelopes-exist");
assert(store.countRunning() === 2, "B5-countRunning-inflated-to-2");

// B6：执行方正常完成 → 真实 transition API：locate 命中 pending/ 副本 → terminal/completed。
const done = store.transition(id, "completed", {
  result: { summary: "real work done", verdicts: [], exitCode: 0, usage: null, completedAt: new Date().toISOString() },
});
assert(done.status === "completed", "B6-transition-completed");
const terminalAfterComplete = JSON.parse(fs.readFileSync(terminalPath, "utf-8"));
assert(terminalAfterComplete.result?.summary === "real work done", "B7-terminal-has-completed-result");
assert(fs.existsSync(runningPath), "B8-ghost-running-copy-survives");

// B9：下一轮真实 sweep()：幽灵副本 lease 过期＋pid 不存活 → failed(orphaned)
//     → rename 到 terminal/ 覆盖已 completed 的真副本。
const report2 = store.sweep();
evidence["B9-sweep-report"] = report2;
const terminalFinal = JSON.parse(fs.readFileSync(terminalPath, "utf-8"));
evidence["terminal-final-status"] = terminalFinal.status;
evidence["terminal-final-result"] = terminalFinal.result;
assert(report2.orphaned.includes(id), "B9-ghost-reclaimed-as-orphan");
assert(terminalFinal.status === "failed" && terminalFinal.statusReason === "orphaned", "B10-completed-overwritten-by-failed");
assert(terminalFinal.result === null, "B11-completed-result-lost");

console.log(JSON.stringify({ evidence, verdict: "FINDING CONFIRMED (not refuted)" }, null, 2));
