/**
 * Handoff 状态机与 store（02-架构方案 §10.2／§10.5／§10.6 v1.7 权威表；
 * 03 Phase 7 工作项 2／12／13）：
 * - 全部合法转换（含 accepted→failed(target-unavailable/spawn-error)、
 *   running→failed(report-invalid)、running→cancelled(user-abort)）；
 * - 非法转换拒绝（status 字段唯一权威）；
 * - 目录派生索引：转换随 atomic rename 移动；错位由 sweep 修正；
 * - pending/accepted TTL → cancelled(expired)；
 * - 孤儿回收：lease 过期＋owner 不存活 → failed(orphaned)＋审计；
 * - terminal 保留期归档＋handoff-artifacts 清理＋审计；
 * - envelope 可见性（仅 from/to workspace）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HandoffStore, HandoffTransitionError } from "../../src/collaboration/handoff-store.js";
import { DEFAULT_COLLABORATION_CONFIG } from "../../src/collaboration/collab-config.js";
import { readRecentAuditEvents, nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import type { HandoffStatus, HandoffStatusReason } from "../../src/core/domain/handoff.js";
import { FakeClock, makeEnvelope, makeSandbox, WS_A, WS_B, WS_C } from "./handoff-fixtures.js";

function newStore(
  storage: string,
  clock: FakeClock,
  options: { isPidAlive?: (pid: number) => boolean } = {},
): HandoffStore {
  return new HandoffStore(storage, {
    clock: clock.now,
    config: DEFAULT_COLLABORATION_CONFIG,
    ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
  });
}

describe("HandoffStore 状态机（§10.6 v1.7 权威表）", () => {
  it("创建：envelope 落 pending/ 目录、文件 0600、写审计", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      const envelope = makeEnvelope();
      const created = store.create(envelope);
      assert.equal(created.deduplicated, false);
      const filePath = store.layout.envelopePath("pending", envelope.handoffId);
      assert.ok(fs.existsSync(filePath), "envelope 必须写入 pending/");
      const mode = fs.statSync(filePath).mode & 0o777;
      assert.equal(mode, 0o600, "envelope 文件必须 0600");
      const audits = readRecentAuditEvents(registryLayout(storage).auditDir, {
        event: "handoff-create",
      });
      assert.equal(audits.length, 1);
      assert.equal(audits[0]!.handoffId, envelope.handoffId);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("合法转换全表通过且目录索引随 rename 移动", () => {
    const rows: Array<{
      path: Array<{ to: HandoffStatus; reason?: HandoffStatusReason }>;
      finalDir: "pending" | "running" | "terminal";
    }> = [
      // pending → accepted → running → completed
      { path: [{ to: "accepted" }, { to: "running" }, { to: "completed" }], finalDir: "terminal" },
      // accepted → failed(target-unavailable)（不启动子进程）
      { path: [{ to: "accepted" }, { to: "failed", reason: "target-unavailable" }], finalDir: "terminal" },
      // accepted → failed(spawn-error)
      { path: [{ to: "accepted" }, { to: "failed", reason: "spawn-error" }], finalDir: "terminal" },
      // running → failed(report-invalid)
      {
        path: [{ to: "accepted" }, { to: "running" }, { to: "failed", reason: "report-invalid" }],
        finalDir: "terminal",
      },
      // running → failed(timeout / orphaned / workspace-mismatch / error)
      {
        path: [{ to: "accepted" }, { to: "running" }, { to: "failed", reason: "timeout" }],
        finalDir: "terminal",
      },
      {
        path: [{ to: "accepted" }, { to: "running" }, { to: "failed", reason: "workspace-mismatch" }],
        finalDir: "terminal",
      },
      // running → cancelled(user-abort)（用户取消不落 failed）
      {
        path: [{ to: "accepted" }, { to: "running" }, { to: "cancelled", reason: "user-abort" }],
        finalDir: "terminal",
      },
      // pending → cancelled(expired)
      { path: [{ to: "cancelled", reason: "expired" }], finalDir: "terminal" },
      // accepted → cancelled(expired)
      { path: [{ to: "accepted" }, { to: "cancelled", reason: "expired" }], finalDir: "terminal" },
    ];
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      for (const row of rows) {
        const envelope = makeEnvelope();
        store.create(envelope);
        let last = envelope;
        for (const step of row.path) {
          last = store.transition(envelope.handoffId, step.to, {
            statusReason: step.reason ?? null,
          });
          assert.equal(last.status, step.to);
          if (step.reason) assert.equal(last.statusReason, step.reason);
        }
        assert.ok(
          fs.existsSync(store.layout.envelopePath(row.finalDir, envelope.handoffId)),
          `envelope 必须位于 ${row.finalDir}/`,
        );
        // 其他目录不得残留副本。
        for (const dir of ["pending", "running", "terminal"] as const) {
          if (dir === row.finalDir) continue;
          assert.ok(!fs.existsSync(store.layout.envelopePath(dir, envelope.handoffId)));
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("非法转换拒绝：终态不可再转换、pending 不能直达 running", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      const a = makeEnvelope();
      store.create(a);
      // pending → running 非法（必须先经用户确认 accepted）。
      assert.throws(
        () => store.transition(a.handoffId, "running"),
        HandoffTransitionError,
      );
      // pending → completed 非法。
      assert.throws(() => store.transition(a.handoffId, "completed"), HandoffTransitionError);
      store.transition(a.handoffId, "accepted");
      store.transition(a.handoffId, "running");
      store.transition(a.handoffId, "completed");
      for (const to of ["pending", "accepted", "running", "failed", "cancelled"] as const) {
        assert.throws(() => store.transition(a.handoffId, to), HandoffTransitionError);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("status 是唯一权威：手工错位文件由 sweep 修正回正确目录", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      const envelope = makeEnvelope();
      store.create(envelope);
      // 模拟崩溃遗留：status=pending 的文件被错放进 running/。
      const wrong = store.layout.envelopePath("running", envelope.handoffId);
      fs.mkdirSync(path.dirname(wrong), { recursive: true });
      fs.renameSync(store.layout.envelopePath("pending", envelope.handoffId), wrong);
      const report = store.sweep();
      assert.deepEqual(report.repairedIndex, [envelope.handoffId]);
      assert.ok(fs.existsSync(store.layout.envelopePath("pending", envelope.handoffId)));
      assert.equal(store.read(envelope.handoffId).status, "pending");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("pending/accepted TTL 过期 → cancelled(expired)（§10.5）", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      const pendingOld = makeEnvelope({ createdAt: nowSingaporeIso(clock.now()) });
      const acceptedOld = makeEnvelope({ createdAt: nowSingaporeIso(clock.now()) });
      const fresh = makeEnvelope({ createdAt: nowSingaporeIso(clock.now()) });
      store.create(pendingOld);
      store.create(acceptedOld);
      store.transition(acceptedOld.handoffId, "accepted");
      // TTL 之后创建 fresh，使其保持在窗口内。
      clock.advance(DEFAULT_COLLABORATION_CONFIG.pendingTtlHours * 3_600_000 + 60_000);
      const freshLate = { ...fresh, createdAt: nowSingaporeIso(clock.now()) };
      store.create(freshLate);
      const report = store.sweep();
      assert.deepEqual(new Set(report.expired), new Set([pendingOld.handoffId, acceptedOld.handoffId]));
      assert.equal(store.read(pendingOld.handoffId).status, "cancelled");
      assert.equal(store.read(pendingOld.handoffId).statusReason, "expired");
      assert.equal(store.read(acceptedOld.handoffId).statusReason, "expired");
      assert.equal(store.read(freshLate.handoffId).status, "pending", "窗口内的不受影响");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("孤儿回收：lease 过期且 owner 不存活 → failed(orphaned)＋审计", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock, { isPidAlive: () => false });
      const envelope = makeEnvelope();
      store.create(envelope);
      store.transition(envelope.handoffId, "accepted");
      store.transition(envelope.handoffId, "running", {
        executor: {
          pid: 999_999,
          host: os.hostname(),
          startedAt: nowSingaporeIso(clock.now()),
          leaseExpiresAt: nowSingaporeIso(clock.now() + 1_000),
        },
      });
      clock.advance(2_000);
      const report = store.sweep();
      assert.deepEqual(report.orphaned, [envelope.handoffId]);
      const final = store.read(envelope.handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "orphaned");
      const audits = readRecentAuditEvents(registryLayout(storage).auditDir, {
        event: "handoff-orphan-reclaimed",
      });
      assert.equal(audits.length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("owner 存活时 lease 过期不回收（liveness 判定生效）", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock, { isPidAlive: () => true });
      const envelope = makeEnvelope();
      store.create(envelope);
      store.transition(envelope.handoffId, "accepted");
      store.transition(envelope.handoffId, "running", {
        executor: {
          pid: process.pid,
          host: os.hostname(),
          startedAt: nowSingaporeIso(clock.now()),
          leaseExpiresAt: nowSingaporeIso(clock.now() + 1_000),
        },
      });
      clock.advance(2_000);
      const report = store.sweep();
      assert.deepEqual(report.orphaned, []);
      assert.equal(store.read(envelope.handoffId).status, "running");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("terminal 保留期：到期 envelope 归档＋artifacts 清理＋审计（§11.5）", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      const envelope = makeEnvelope();
      store.create(envelope);
      store.transition(envelope.handoffId, "cancelled", { statusReason: "expired" });
      // 目标侧诊断附件存在。
      const artifacts = store.artifactsDir(envelope.toWorkspaceId, envelope.handoffId);
      fs.mkdirSync(artifacts, { recursive: true });
      fs.writeFileSync(path.join(artifacts, "events.ndjson"), "{}\n");
      // 把 terminal 文件 mtime 拨回保留期之前。
      const terminalPath = store.layout.envelopePath("terminal", envelope.handoffId);
      const oldSec = (clock.now() - 31 * 86_400_000) / 1000;
      fs.utimesSync(terminalPath, oldSec, oldSec);
      const archived = store.sweepRetention();
      assert.deepEqual(archived, [envelope.handoffId]);
      assert.ok(!fs.existsSync(terminalPath));
      assert.ok(fs.existsSync(store.layout.archivedEnvelopePath(envelope.handoffId)));
      assert.ok(!fs.existsSync(artifacts), "artifacts 必须随 envelope 保留期清理");
      const audits = readRecentAuditEvents(registryLayout(storage).auditDir, {
        event: "handoff-archive",
      });
      assert.equal(audits.length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("envelope 可见性：仅 from/to workspace；第三方拒绝（§6.8）", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      const envelope = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B });
      store.create(envelope);
      const read = store.read(envelope.handoffId);
      assert.equal(store.canReadEnvelope(read, WS_A), true);
      assert.equal(store.canReadEnvelope(read, WS_B), true);
      assert.equal(store.canReadEnvelope(read, WS_C), false);
      assert.equal(store.canReadEnvelope(read, null), true, "本机用户命令面可读");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writeGrant 只能附着 pending/accepted，且必须绑定同一 handoffId", () => {
    const { root, storage } = makeSandbox();
    try {
      const clock = new FakeClock();
      const store = newStore(storage, clock);
      const envelope = makeEnvelope();
      store.create(envelope);
      const grant = {
        grantId: "g-1",
        handoffId: envelope.handoffId,
        tools: ["write"],
        issuedAt: nowSingaporeIso(clock.now()),
        expiresAt: nowSingaporeIso(clock.now() + 60_000),
      };
      const updated = store.attachWriteGrant(envelope.handoffId, grant);
      assert.deepEqual(updated.writeGrant?.tools, ["write"]);
      assert.throws(() =>
        store.attachWriteGrant(envelope.handoffId, { ...grant, handoffId: "other" }),
      );
      store.transition(envelope.handoffId, "accepted");
      store.transition(envelope.handoffId, "running");
      assert.throws(() => store.attachWriteGrant(envelope.handoffId, grant));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
