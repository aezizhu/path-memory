/**
 * Workspace store 测试（Phase 4 工作项 2／§6.5／§9.2／§9.4 第 1 条）：
 * - 骨架建立（内容文件＋daily/proposals/handoff-artifacts 目录）；
 * - CAS 写入与 revision（identityRevision 不受内容写入影响，§6.3）；
 * - A 本地事实不出现在 B（Phase 4 Exit Gate 隔离项）；
 * - daily 列表／读写与检索文档构建（untrusted 标注）；
 * - 恢复路径与 degraded。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { WorkspaceStore } from "../../src/core/services/workspace-store.js";
import { asWorkspaceId } from "../../src/core/domain/ids.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { readWorkspaceMeta } from "../../src/storage/registry/identity-projection.js";
import { stealableCoordinators } from "../helpers/lock-steal.js";

const FIELDS = {
  agentName: "test-agent",
  displayName: "Test Agent",
  publicRole: "testing",
  state: "active" as const,
};

function makeStore(): { root: string; store: WorkspaceStore; id: WorkspaceId } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-workspace-test-"));
  const store = new WorkspaceStore(path.join(root, "storage"), { lockWaitMs: 15_000 });
  const id = asWorkspaceId(randomUUID())!;
  return { root, store, id };
}

function auditEvents(store: WorkspaceStore, event: string): number {
  if (!fs.existsSync(store.registry.auditDir)) return 0;
  return fs
    .readdirSync(store.registry.auditDir)
    .flatMap((f) =>
      fs
        .readFileSync(path.join(store.registry.auditDir, f), "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { event: string }).event),
    )
    .filter((e) => e === event).length;
}

describe("WorkspaceStore 骨架与加载（§6.5）", () => {
  it("ensureWorkspace 建立 workspace.json＋三个内容文件＋三个子目录（0700）", () => {
    const { root, store, id } = makeStore();
    try {
      const meta = store.ensureWorkspace(id, FIELDS);
      assert.equal(meta.revision, 0);
      assert.equal(meta.identityRevision, 0);
      for (const name of ["IDENTITY.md", "MEMORY.md", "DECISIONS.md"] as const) {
        assert.ok(fs.existsSync(store.layout.workspaceFilePath(id, name)));
      }
      for (const dir of [
        store.layout.workspaceDailyDir(id),
        store.layout.workspaceProposalsDir(id),
        store.layout.workspaceHandoffArtifactsDir(id),
      ]) {
        assert.ok(fs.existsSync(dir), `${dir} 应已创建`);
      }
      const load = store.load(id);
      assert.ok(load.ok);
      if (load.ok) {
        assert.equal(load.value.memory.content, "");
        assert.deepEqual(load.value.daily, []);
        assert.deepEqual(load.value.proposalIds, []);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("未注册 workspace 加载 → degraded（不折叠为空记忆）", () => {
    const { root, store, id } = makeStore();
    try {
      const result = store.load(id);
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.error, /workspace\.json missing/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("WorkspaceStore CAS 写入（§9.2／§8.2／§6.3）", () => {
  it("写 MEMORY.md：revision+1、identityRevision 不变、审计、回读校验", () => {
    const { root, store, id } = makeStore();
    try {
      store.ensureWorkspace(id, FIELDS);
      const write = store.write({
        workspaceId: id,
        fileName: "MEMORY.md",
        content: "# 项目事实\nAPI 端口 4000。\n",
        baseRevision: 0,
        reason: "test",
      });
      assert.equal(write.ok, true);
      assert.equal(write.revision, 1);
      assert.equal(write.readBackVerified, true);
      const load = store.load(id);
      assert.ok(load.ok);
      if (load.ok) {
        assert.equal(load.value.meta.revision, 1);
        assert.equal(load.value.meta.identityRevision, 0, "内容写入不得递增 identityRevision");
        assert.match(load.value.memory.content, /4000/);
      }
      assert.equal(auditEvents(store, "workspace-write"), 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("stale base revision 拒绝写入并返回当前 revision；磁盘内容不被覆盖", () => {
    const { root, store, id } = makeStore();
    try {
      store.ensureWorkspace(id, FIELDS);
      const w1 = store.write({
        workspaceId: id,
        fileName: "DECISIONS.md",
        content: "决定 A\n",
        baseRevision: 0,
        reason: "w1",
      });
      assert.equal(w1.ok, true);
      const w2 = store.write({
        workspaceId: id,
        fileName: "DECISIONS.md",
        content: "旧基准决定 B\n",
        baseRevision: 0,
        reason: "w2",
      });
      assert.equal(w2.ok, false);
      assert.equal(w2.revision, 1);
      assert.match(w2.error ?? "", /CAS conflict/);
      assert.equal(
        fs.readFileSync(store.layout.workspaceFilePath(id, "DECISIONS.md"), "utf-8"),
        "决定 A\n",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Workspace 隔离（Phase 4 Exit Gate：A 本地事实不出现在 B）", () => {
  it("同一存储根下两个 workspace 的内容互不可见", () => {
    const { root, store } = makeStore();
    try {
      const a = asWorkspaceId(randomUUID())!;
      const b = asWorkspaceId(randomUUID())!;
      store.ensureWorkspace(a, FIELDS);
      store.ensureWorkspace(b, { ...FIELDS, agentName: "agent-b" });
      store.write({
        workspaceId: a,
        fileName: "MEMORY.md",
        content: "A 的私有事实：数据库口令位置在 vault。\n",
        baseRevision: 0,
        reason: "t",
      });
      const loadB = store.load(b);
      assert.ok(loadB.ok);
      if (loadB.ok) {
        assert.equal(loadB.value.memory.content, "");
        assert.ok(!loadB.value.memory.content.includes("私有事实"));
      }
      const docsB = store.buildSearchDocuments(b);
      assert.ok(
        docsB.every((d) => !d.content.includes("私有事实")),
        "B 的检索文档不得含 A 内容",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("daily（§6.5：按需检索，不全量注入）", () => {
  it("writeDaily 校验日期格式；写入后 load().daily 可见、readDaily 可读", () => {
    const { root, store, id } = makeStore();
    try {
      store.ensureWorkspace(id, FIELDS);
      const bad = store.writeDaily(id, "not-a-date", "x");
      assert.equal(bad.ok, false);
      assert.match(bad.error ?? "", /invalid daily date/);

      const good = store.writeDaily(id, "2026-08-11", "## 今日\n调试了 PWM 风扇。\n");
      assert.equal(good.ok, true);
      const load = store.load(id);
      assert.ok(load.ok);
      if (load.ok) {
        assert.deepEqual(load.value.daily, [
          { date: "2026-08-11", relativePath: "daily/2026-08-11.md" },
        ]);
      }
      assert.match(store.readDaily(id, "2026-08-11") ?? "", /PWM/);
      assert.equal(auditEvents(store, "workspace-daily-write"), 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("daily 写入不 bump 内容 revision", () => {
    const { root, store, id } = makeStore();
    try {
      store.ensureWorkspace(id, FIELDS);
      store.writeDaily(id, "2026-08-11", "过程记录\n");
      const load = store.load(id);
      assert.ok(load.ok);
      if (load.ok) assert.equal(load.value.meta.revision, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("buildSearchDocuments：MEMORY／DECISIONS 可信、daily untrusted、near-N 条限制", () => {
    const { root, store, id } = makeStore();
    try {
      store.ensureWorkspace(id, FIELDS);
      store.write({
        workspaceId: id,
        fileName: "MEMORY.md",
        content: "长期事实\n",
        baseRevision: 0,
        reason: "t",
      });
      for (const date of ["2026-08-01", "2026-08-02", "2026-08-03"]) {
        store.writeDaily(id, date, `daily ${date}\n`);
      }
      const docs = store.buildSearchDocuments(id, { recentDailyLimit: 2 });
      const memoryDoc = docs.find((d) => d.file.endsWith("MEMORY.md"))!;
      assert.equal(memoryDoc.untrusted, false);
      const dailyDocs = docs.filter((d) => d.date !== null);
      assert.equal(dailyDocs.length, 2, "只取近 N 天 daily");
      assert.deepEqual(
        dailyDocs.map((d) => d.date),
        ["2026-08-02", "2026-08-03"],
      );
      assert.ok(dailyDocs.every((d) => d.untrusted), "daily 必须标注 untrusted");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("WorkspaceStore 恢复（§9.4 第 1 条）", () => {
  it("外部手工编辑 → 重建 hash、revision+1、identityRevision 就地保留、审计", () => {
    const { root, store, id } = makeStore();
    try {
      store.ensureWorkspace(id, FIELDS);
      fs.writeFileSync(store.layout.workspaceFilePath(id, "MEMORY.md"), "外部编辑的内容\n");
      const result = store.load(id);
      assert.ok(result.ok);
      if (result.ok) {
        assert.equal(result.recovered, true);
        assert.equal(result.value.meta.revision, 1);
        assert.equal(result.value.meta.identityRevision, 0, "identityRevision 就地保留");
        assert.match(result.value.memory.content, /外部编辑/);
      }
      assert.equal(auditEvents(store, "workspace-recovery"), 1);
      const again = store.load(id);
      assert.ok(again.ok);
      if (again.ok) assert.equal(again.recovered, false, "恢复幂等");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("内容文件丢失（记录 hash 非空）→ degraded，不把空内容当成功加载（§16）", () => {
    const { root, store, id } = makeStore();
    try {
      store.ensureWorkspace(id, FIELDS);
      store.write({
        workspaceId: id,
        fileName: "MEMORY.md",
        content: "会丢失的内容\n",
        baseRevision: 0,
        reason: "t",
      });
      fs.rmSync(store.layout.workspaceFilePath(id, "MEMORY.md"));
      const result = store.load(id);
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.error, /MEMORY\.md/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("WorkspaceStore §9.1 夺锁 fence（防丢更新回归）", () => {
  it("持锁者写事务中途被夺锁：fence 放弃写入，peer 的已提交记忆不被覆盖", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-ws-fence-"));
    try {
      const storageRoot = path.join(root, "storage");
      const { victim, peer } = stealableCoordinators(registryLayout(storageRoot).locksDbPath);
      const id = asWorkspaceId(randomUUID())!;

      // peer 协调器建立 workspace 并写入基线 rev（seed 内容 = A-BASE）。
      const peerStore = new WorkspaceStore(storageRoot, {
        lockCoordinator: peer,
        lockWaitMs: 15_000,
      });
      peerStore.ensureWorkspace(id, FIELDS);
      const seed = peerStore.write({
        workspaceId: id,
        fileName: "MEMORY.md",
        content: "A-BASE\n",
        baseRevision: 0,
        reason: "seed",
      });
      assert.ok(seed.ok, `seed 写入应成功：${seed.error}`);
      const baseRev = seed.revision;

      // victim 的注入时钟：其 write 事务内（early-read 之后、发布 fence 之前）
      // 触发一次 peer 夺锁提交 rev+1（内容 = B-COMMITTED），模拟持锁者 A 恰在
      // 此刻被挂起 >staleMs、租约被合法夺走。
      let fired = false;
      const victimStore = new WorkspaceStore(storageRoot, {
        lockCoordinator: victim,
        lockWaitMs: 15_000,
        clock: () => {
          if (!fired) {
            fired = true;
            const commit = peerStore.write({
              workspaceId: id,
              fileName: "MEMORY.md",
              content: "B-COMMITTED\n",
              baseRevision: baseRev,
              reason: "peer-commit",
            });
            assert.ok(commit.ok, `peer 夺锁提交应成功：${commit.error}`);
          }
          return Date.now();
        },
      });

      // A 用已过期的 baseRev 恢复写入：无 fence 时会以过期快照通过 CAS 并覆盖
      // B 的已提交写。有 fence 时必须放弃。
      const late = victimStore.write({
        workspaceId: id,
        fileName: "MEMORY.md",
        content: "A-LATE-OVERWRITE\n",
        baseRevision: baseRev,
        reason: "victim-late",
      });

      assert.ok(fired, "注入的 peer 提交必须已发生");
      assert.equal(late.ok, false, "被夺锁的持锁者写入必须失败（fence）");
      // 核心不变量（§9.2 no-lost-update）：B 的已提交记忆未被覆盖。
      const onDisk = fs.readFileSync(victimStore.layout.workspaceFilePath(id, "MEMORY.md"), "utf-8");
      assert.equal(onDisk, "B-COMMITTED\n", "peer 已提交的记忆绝不能被过期持锁者覆盖");
      // 磁盘 revision 停在 peer 的 rev（victim 未 bump／未撕裂计数器）。
      const meta = readWorkspaceMeta(victimStore.registry, id)!;
      assert.equal(meta.revision, baseRev + 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
