/**
 * 单一锁权威 fail-closed（03 Phase 5 安全清单最后一条，§9.1／ADR-05）：
 * lockMode=sqlite 下无 SQLite 能力的进程不得获得任何写锁——拒绝写、
 * 报 degraded，不得私自降级为 mkdir 锁。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import {
  createLockCoordinatorForMode,
  DegradedLockError,
  readLockMode,
} from "../../src/storage/locks/lock-mode.js";
import { WorkspaceStore } from "../../src/core/services/workspace-store.js";
import { MasterStore } from "../../src/core/services/master-store.js";
import { asWorkspaceId } from "../../src/core/domain/ids.js";

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wsm-lockmode-test-"));
}

describe("lockMode 读取（config.json 唯一权威）", () => {
  it("缺失／损坏默认 sqlite；显式值生效", () => {
    const root = makeRoot();
    try {
      assert.equal(readLockMode(root), "sqlite");
      fs.writeFileSync(path.join(root, "config.json"), "{broken");
      assert.equal(readLockMode(root), "sqlite");
      fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lockMode: "dir" }));
      assert.equal(readLockMode(root), "dir");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("lockMode=sqlite ＋ SQLite 不可用 → fail closed", () => {
  it("坐标器 degraded；tryAcquire 抛 DegradedLockError；不产生 locks/ mkdir 目录", () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lockMode: "sqlite" }));
      const decision = createLockCoordinatorForMode(root, { sqliteAvailable: false });
      assert.equal(decision.degraded, true);
      assert.throws(
        () => decision.coordinator.tryAcquire("registry", { staleMs: 1000 }),
        DegradedLockError,
      );
      // 绝不私自降级为 mkdir 锁：locks/ 目录不得出现锁目录。
      const locksDir = path.join(root, "locks");
      assert.ok(
        !fs.existsSync(locksDir) || fs.readdirSync(locksDir).length === 0,
        "禁止降级为 mkdir 锁",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("store 全部写路径拒绝：workspace/master 写与恢复均失败且零落盘", () => {
    const root = makeRoot();
    try {
      const storageRoot = path.join(root, "storage");
      fs.mkdirSync(storageRoot, { recursive: true });
      fs.writeFileSync(
        path.join(storageRoot, "config.json"),
        JSON.stringify({ lockMode: "sqlite" }),
      );
      const decision = createLockCoordinatorForMode(storageRoot, { sqliteAvailable: false });
      const workspace = new WorkspaceStore(storageRoot, {
        lockCoordinator: decision.coordinator,
        lockWaitMs: 500,
      });
      const master = new MasterStore(storageRoot, {
        lockCoordinator: decision.coordinator,
        lockWaitMs: 500,
      });
      const id = asWorkspaceId(randomUUID())!;

      assert.throws(() => workspace.ensureWorkspace(id, {
        agentName: "a",
        displayName: "a",
        publicRole: "",
        state: "active",
      }), DegradedLockError);
      assert.throws(() => master.ensureMaster(), DegradedLockError);
      assert.throws(
        () =>
          workspace.write({
            workspaceId: id,
            fileName: "MEMORY.md",
            content: "x",
            baseRevision: 0,
            reason: "r",
          }),
        DegradedLockError,
      );
      // 零落盘：workspaces/ 与 master/ 未被创建。
      assert.equal(fs.existsSync(path.join(storageRoot, "workspaces", id)), false);
      assert.equal(fs.existsSync(path.join(storageRoot, "master", "manifest.json")), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("SQLite 可用时正常发锁（对照组）", () => {
    const root = makeRoot();
    try {
      const decision = createLockCoordinatorForMode(root, { sqliteAvailable: true });
      assert.equal(decision.degraded, false);
      const lease = decision.coordinator.tryAcquire("registry", { staleMs: 30_000 });
      assert.ok(lease);
      lease!.release();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lockMode="dir"：本仓无 mkdir 实现 → 同样 fail closed（不引入第二套锁语义）', () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lockMode: "dir" }));
      const decision = createLockCoordinatorForMode(root, { sqliteAvailable: true });
      assert.equal(decision.degraded, true);
      assert.throws(
        () => decision.coordinator.tryAcquire("registry", { staleMs: 1000 }),
        DegradedLockError,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
