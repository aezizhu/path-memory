/**
 * Master store 测试（Phase 4 工作项 1／§6.4／§9.2／§9.4 第 1 条）：
 * - 初始化幂等、manifest revision／hash；
 * - CAS 写入（base revision 失配拒绝并返回当前 revision）；
 * - 外部编辑／manifest 缺失的恢复路径（recovery 审计、revision bump）；
 * - 未初始化＝degraded，不折叠为空记忆。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MasterStore } from "../../src/core/services/master-store.js";
import { sha256Hex } from "../../src/storage/registry/atomic-file.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { stealableCoordinators } from "../helpers/lock-steal.js";

function makeStore(): { root: string; store: MasterStore } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-master-test-"));
  const store = new MasterStore(path.join(root, "storage"), { lockWaitMs: 15_000 });
  return { root, store };
}

function auditEvents(store: MasterStore, event: string): number {
  const auditDir = path.join(store.layout.storageRoot, "audit");
  if (!fs.existsSync(auditDir)) return 0;
  return fs
    .readdirSync(auditDir)
    .flatMap((f) =>
      fs
        .readFileSync(path.join(auditDir, f), "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { event: string }).event),
    )
    .filter((e) => e === event).length;
}

describe("MasterStore 初始化与加载（§6.4）", () => {
  it("ensureMaster 建立四个内容文件＋manifest revision 0；重复调用幂等", () => {
    const { root, store } = makeStore();
    try {
      const m1 = store.ensureMaster();
      assert.equal(m1.revision, 0);
      for (const name of ["BASE_IDENTITY.md", "USER.md", "PRINCIPLES.md", "MEMORY.md"] as const) {
        assert.ok(fs.existsSync(store.layout.masterFilePath(name)), `${name} 应已创建`);
        const content = fs.readFileSync(store.layout.masterFilePath(name), "utf-8");
        assert.equal(m1.hashes[name], sha256Hex(content));
      }
      const m2 = store.ensureMaster();
      assert.equal(m2.revision, 0, "重复初始化不得 bump revision");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("未初始化时 load 返回 degraded，不把缺失当成空记忆（§6.6）", () => {
    const { root, store } = makeStore();
    try {
      const result = store.load();
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.degraded, true);
        assert.match(result.error, /missing/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("load 返回全部四个快照且 hash 与 manifest 一致", () => {
    const { root, store } = makeStore();
    try {
      store.ensureMaster();
      const result = store.load();
      assert.ok(result.ok);
      if (result.ok) {
        assert.equal(result.recovered, false);
        assert.equal(result.value.manifest.revision, 0);
        assert.equal(result.value.principles.hash, result.value.manifest.hashes["PRINCIPLES.md"]);
        assert.match(result.value.user.content, /User/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("MasterStore CAS 写入（§9.2／§8.2）", () => {
  it("正确 base revision 写入成功：revision+1、回读校验、审计", () => {
    const { root, store } = makeStore();
    try {
      store.ensureMaster();
      const write = store.write({
        fileName: "USER.md",
        content: "# User\n更新后的资料 M2。\n",
        baseRevision: 0,
        reason: "test-write",
      });
      assert.equal(write.ok, true);
      assert.equal(write.revision, 1);
      assert.equal(write.readBackVerified, true);
      assert.equal(write.error, null);
      const loaded = store.load();
      assert.ok(loaded.ok);
      if (loaded.ok) {
        assert.equal(loaded.value.manifest.revision, 1);
        assert.match(loaded.value.user.content, /M2/);
      }
      assert.equal(auditEvents(store, "master-write"), 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("stale base revision 被拒绝并返回当前 revision 供重试；不允许 last-write-wins", () => {
    const { root, store } = makeStore();
    try {
      store.ensureMaster();
      const w1 = store.write({
        fileName: "MEMORY.md",
        content: "第一次写入\n",
        baseRevision: 0,
        reason: "w1",
      });
      assert.equal(w1.ok, true);
      const w2 = store.write({
        fileName: "MEMORY.md",
        content: "并发旧基准写入\n",
        baseRevision: 0,
        reason: "w2",
      });
      assert.equal(w2.ok, false);
      assert.equal(w2.revision, 1, "失败结果携带当前实际 revision");
      assert.match(w2.error ?? "", /CAS conflict/);
      // 磁盘内容仍是第一次写入的（未被覆盖）。
      assert.equal(
        fs.readFileSync(store.layout.masterFilePath("MEMORY.md"), "utf-8"),
        "第一次写入\n",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("未初始化时写入失败并报错（不静默创建）", () => {
    const { root, store } = makeStore();
    try {
      const write = store.write({
        fileName: "USER.md",
        content: "x",
        baseRevision: 0,
        reason: "t",
      });
      assert.equal(write.ok, false);
      assert.match(write.error ?? "", /manifest missing/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("MasterStore 崩溃恢复与外部编辑（§9.4 第 1 条）", () => {
  it("外部手工编辑（hash 失配、内容可读）→ 重建 manifest、bump revision、recovery 审计", () => {
    const { root, store } = makeStore();
    try {
      store.ensureMaster();
      fs.writeFileSync(store.layout.masterFilePath("USER.md"), "# User\n外部手工编辑内容。\n");
      const result = store.load();
      assert.ok(result.ok);
      if (result.ok) {
        assert.equal(result.recovered, true);
        assert.equal(result.value.manifest.revision, 1, "恢复分配新 revision");
        assert.match(result.value.user.content, /外部手工编辑/);
      }
      assert.equal(auditEvents(store, "master-recovery"), 1);
      // 幂等：再次加载不再触发恢复。
      const again = store.load();
      assert.ok(again.ok);
      if (again.ok) assert.equal(again.recovered, false);
      assert.equal(auditEvents(store, "master-recovery"), 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("manifest 缺失而内容可读 → 就地重建（不 quarantine、不丢内容）", () => {
    const { root, store } = makeStore();
    try {
      store.ensureMaster();
      store.write({ fileName: "MEMORY.md", content: "重要内容\n", baseRevision: 0, reason: "t" });
      fs.rmSync(store.layout.masterManifestPath);
      const result = store.load();
      assert.ok(result.ok);
      if (result.ok) {
        assert.equal(result.recovered, true);
        assert.equal(result.value.memory.content, "重要内容\n");
        assert.ok(result.value.manifest.revision >= 1);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("恢复后的 CAS 写入以新 revision 为基准（外部编辑不被进行中的写覆盖）", () => {
    const { root, store } = makeStore();
    try {
      store.ensureMaster();
      // 模拟：进程 A 读到 revision 0 后，用户手工编辑文件（§8.2 场景）。
      fs.writeFileSync(store.layout.masterFilePath("USER.md"), "手工改动\n");
      store.load(); // 检测到外部编辑 → revision 1
      const stale = store.write({
        fileName: "USER.md",
        content: "覆盖手工改动\n",
        baseRevision: 0,
        reason: "stale",
      });
      assert.equal(stale.ok, false, "以旧 revision 为基准的写入必须失败重试");
      assert.equal(
        fs.readFileSync(store.layout.masterFilePath("USER.md"), "utf-8"),
        "手工改动\n",
        "人为改动不得被覆盖",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("MasterStore §9.1 夺锁 fence（防丢更新回归）", () => {
  it("持锁者写事务中途被夺锁：fence 放弃写入，peer 的已提交内容不被覆盖", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-master-fence-"));
    try {
      const storageRoot = path.join(root, "storage");
      const { victim, peer } = stealableCoordinators(registryLayout(storageRoot).locksDbPath);

      const peerStore = new MasterStore(storageRoot, { lockCoordinator: peer, lockWaitMs: 15_000 });
      peerStore.ensureMaster();
      const seed = peerStore.write({
        fileName: "MEMORY.md",
        content: "MASTER-A-BASE\n",
        baseRevision: 0,
        reason: "seed",
      });
      assert.ok(seed.ok, `seed 写入应成功：${seed.error}`);
      const baseRev = seed.revision;

      // victim 的注入时钟：write 事务内（early-read 之后、发布 fence 之前）触发
      // 一次 peer 夺锁提交 rev+1（内容 = MASTER-B-COMMITTED）。
      let fired = false;
      const victimStore = new MasterStore(storageRoot, {
        lockCoordinator: victim,
        lockWaitMs: 15_000,
        clock: () => {
          if (!fired) {
            fired = true;
            const commit = peerStore.write({
              fileName: "MEMORY.md",
              content: "MASTER-B-COMMITTED\n",
              baseRevision: baseRev,
              reason: "peer-commit",
            });
            assert.ok(commit.ok, `peer 夺锁提交应成功：${commit.error}`);
          }
          return Date.now();
        },
      });

      const late = victimStore.write({
        fileName: "MEMORY.md",
        content: "MASTER-A-LATE-OVERWRITE\n",
        baseRevision: baseRev,
        reason: "victim-late",
      });

      assert.ok(fired, "注入的 peer 提交必须已发生");
      assert.equal(late.ok, false, "被夺锁的持锁者写入必须失败（fence）");
      assert.equal(late.revision, baseRev + 1, "返回 peer 的当前 revision 供重试");
      const onDisk = fs.readFileSync(victimStore.layout.masterFilePath("MEMORY.md"), "utf-8");
      assert.equal(onDisk, "MASTER-B-COMMITTED\n", "peer 已提交的 master 内容绝不能被覆盖");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
