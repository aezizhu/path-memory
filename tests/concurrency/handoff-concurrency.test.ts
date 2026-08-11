/**
 * Handoff 并发（03 Phase 7 Exit Gate"多任务并发不损坏 Registry 或
 * handoff store"＋§9.3"执行中 kill 父进程"）——全部真实多进程：
 * - N 进程并发创建（不同任务）：store 完整、envelope 数正确、全部可解析；
 * - N 进程并发创建（同一任务）：idempotency 锁内去重收敛为单一 envelope；
 * - N 进程并发竞争同一 accepted→running 转换：恰好一个成功；
 * - 执行中 SIGKILL 来源进程：lease 过期后 sweep 回收为 failed(orphaned)。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { AtomicLockCoordinator } from "../../src/storage/locks/atomic-lock-coordinator.js";
import { handoffLockKey, stateDirOf } from "../../src/collaboration/handoff-paths.js";
import { readRecentAuditEvents } from "../../src/storage/registry/atomic-file.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { makeEnvelope, WS_A, WS_B } from "../unit/handoff-fixtures.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function runChild(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(HERE, script), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function makeStorage(): { root: string; storage: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-handoff-conc-"));
  return { root, storage: path.join(root, "storage") };
}

describe("handoff 并发（真实多进程）", () => {
  it("8 进程并发创建不同任务：store 完整、8 个 envelope 全部可读", async () => {
    const { root, storage } = makeStorage();
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => runChild("handoff-create-child.ts", [storage, `task-${i}`])),
      );
      for (const r of results) assert.equal(r.code, 0, r.stderr);
      const store = new HandoffStore(storage);
      const all = store.list();
      assert.equal(all.length, 8);
      // 每个 envelope 可读且结构完整（validateEnvelope 在 read 内执行）。
      for (const envelope of all) {
        assert.equal(store.read(envelope.handoffId).status, "pending");
      }
      const audits = readRecentAuditEvents(registryLayout(storage).auditDir, {
        event: "handoff-create",
      });
      assert.equal(audits.length, 8);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("6 进程并发创建同一任务：idempotency 去重收敛为单一 envelope", async () => {
    const { root, storage } = makeStorage();
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          runChild("handoff-create-child.ts", [storage, "the very same task"]),
        ),
      );
      const ids = new Set<string>();
      let dedupes = 0;
      for (const r of results) {
        assert.equal(r.code, 0, r.stderr);
        const out = JSON.parse(r.stdout.trim()) as { handoffId: string; deduplicated: boolean };
        ids.add(out.handoffId);
        if (out.deduplicated) dedupes++;
      }
      assert.equal(ids.size, 1, "同 idempotencyKey 必须收敛为单一 handoff");
      assert.equal(dedupes, 5, "其余 5 个进程必须命中去重");
      assert.equal(new HandoffStore(storage).list().length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("4 进程竞争同一 accepted→running：恰好一个成功，store 未损坏", async () => {
    const { root, storage } = makeStorage();
    try {
      const store = new HandoffStore(storage);
      const envelope = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B });
      store.create(envelope);
      store.transition(envelope.handoffId, "accepted");
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          runChild("handoff-transition-child.ts", [storage, envelope.handoffId, "running"]),
        ),
      );
      const outcomes = results.map((r) => r.stdout.trim());
      assert.equal(outcomes.filter((o) => o === "ok").length, 1, `恰好一个赢家：${outcomes}`);
      assert.equal(outcomes.filter((o) => o === "illegal").length, 3);
      const final = store.read(envelope.handoffId);
      assert.equal(final.status, "running");
      assert.ok(final.executor, "赢家必须写入 executor");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("sweep 索引修复持 per-handoff 锁：与 in-flight transition 互斥，不复制/覆盖 envelope（回归）", async () => {
    const { root, storage } = makeStorage();
    try {
      // 共享锁协调器：外部（模拟 in-flight transition）与 store 争同一 per-handoff 锁。
      const coordinator = AtomicLockCoordinator.shared(registryLayout(storage).locksDbPath);
      const store = new HandoffStore(storage, {
        lockCoordinator: coordinator,
        lockWaitMs: 300, // 锁被占用时快速超时，验证 sweep 放弃而非强行 rename
        lockStaleMs: 30_000,
      });
      const envelope = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B });
      store.create(envelope); // 落 pending/
      // 制造「目录与 status 不符」的 transition 中间态：原位改 status→running，文件仍在 pending/。
      const pendingPath = store.layout.envelopePath(stateDirOf("pending"), envelope.handoffId);
      const runningPath = store.layout.envelopePath(stateDirOf("running"), envelope.handoffId);
      const raw = JSON.parse(fs.readFileSync(pendingPath, "utf-8")) as Record<string, unknown>;
      raw.status = "running";
      fs.writeFileSync(pendingPath, `${JSON.stringify(raw, null, 2)}\n`);

      // 外部持有该 handoff 的锁（模拟正在执行两步 rename 协议的 transition）。
      const held = coordinator.tryAcquire(handoffLockKey(envelope.handoffId), { staleMs: 30_000 });
      assert.ok(held, "测试前置：外部必须成功持锁");

      // 锁被占用期间 sweep：索引修复必须放弃（不得强行 rename → 否则与 transition 竞争复制副本）。
      const blockedReport = store.sweep();
      assert.equal(blockedReport.repairedIndex.length, 0, "持锁期间 sweep 不得修复索引");
      assert.ok(fs.existsSync(pendingPath), "文件必须仍在原目录（未被强行搬走）");
      assert.ok(!fs.existsSync(runningPath), "绝不能在 running/ 复制出第二个副本");

      // 释放锁后再 sweep：正常修复到 running/，原目录副本清除。
      held!.release();
      const okReport = store.sweep();
      assert.ok(okReport.repairedIndex.includes(envelope.handoffId), "释放后 sweep 应修复索引");
      assert.ok(fs.existsSync(runningPath), "修复后 envelope 落 running/");
      assert.ok(!fs.existsSync(pendingPath), "修复后原目录副本必须消失（无重复）");
      assert.equal(store.read(envelope.handoffId).status, "running");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("执行中 SIGKILL 来源进程：sweep 回收孤儿为 failed(orphaned)（§9.3）", async () => {
    const { root, storage } = makeStorage();
    try {
      // 启动"来源进程"：创建并持有 running envelope（短 lease），然后长眠。
      const parent = spawn(
        process.execPath,
        ["--import", "tsx", path.join(HERE, "handoff-orphan-parent.ts"), storage, "1200"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const handoffId = await new Promise<string>((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => reject(new Error(`orphan parent 未就绪: ${buffer}`)), 30_000);
        parent.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString();
          const line = buffer.split("\n")[0];
          if (line && line.trim().length > 0) {
            clearTimeout(timer);
            resolve(line.trim());
          }
        });
        parent.on("close", (code) => reject(new Error(`orphan parent 提前退出 code=${code}`)));
      });
      // 模拟父进程崩溃：SIGKILL（无清理机会）。
      parent.removeAllListeners("close");
      parent.kill("SIGKILL");
      await new Promise((resolve) => parent.on("close", resolve));

      const store = new HandoffStore(storage);
      assert.equal(store.read(handoffId).status, "running", "kill 后 envelope 仍显示 running");
      // lease（1200ms）过期前不回收。
      const early = store.sweep();
      void early; // owner 已死但 lease 可能未过期；不断言，等待过期后强断言。
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const report = store.sweep();
      const final = store.read(handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "orphaned");
      assert.ok(
        report.orphaned.includes(handoffId) || early.orphaned.includes(handoffId),
        "sweep 必须报告孤儿回收",
      );
      const audits = readRecentAuditEvents(registryLayout(storage).auditDir, {
        event: "handoff-orphan-reclaimed",
      });
      assert.equal(audits.length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
