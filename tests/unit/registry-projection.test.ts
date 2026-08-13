/**
 * 两步投影协议＋projection-repair 测试（§6.3／§9.4 第 4 条，v1.7 语义）：
 * - identityRevision 仅公开投影字段实际变更时递增；
 * - 失配以 workspace 为权威重放，写 projection-repair 审计，幂等；
 * - 崩溃点：第一步完成后子进程被 SIGKILL（见另一用例，真子进程）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import { readWorkspaceMeta } from "../../src/storage/registry/identity-projection.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { stealableCoordinators } from "../helpers/lock-steal.js";

function makeStore(): { root: string; store: RegistryStore; project: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-projection-test-"));
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const store = new RegistryStore(path.join(root, "storage"), { lockWaitMs: 15_000 });
  return { root, store, project };
}

function auditEvents(store: RegistryStore, event: string): number {
  if (!fs.existsSync(store.layout.auditDir)) return 0;
  return fs
    .readdirSync(store.layout.auditDir)
    .flatMap((f) =>
      fs
        .readFileSync(path.join(store.layout.auditDir, f), "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { event: string }).event),
    )
    .filter((e) => e === event).length;
}

describe("两步投影协议（§6.3）", () => {
  it("注册即对齐：identityRevision 0 ＝ sourceRevision 0，骨架 workspace.json 落地", () => {
    const { root, store, project } = makeStore();
    try {
      const resolved = resolveWorkspaceOrThrow(store, project);
      const meta = readWorkspaceMeta(store.layout, resolved.workspaceId);
      assert.ok(meta);
      assert.equal(meta!.identityRevision, 0);
      assert.equal(store.load().workspaces[resolved.workspaceId]!.sourceRevision, 0);
      assert.deepEqual(store.repairProjections().repaired, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("普通内容写入不递增 identityRevision，不触发假修复与审计噪音", () => {
    const { root, store, project } = makeStore();
    try {
      const { workspaceId } = resolveWorkspaceOrThrow(store, project);
      const w1 = store.writeIdentity(workspaceId, { identityMarkdown: "# 角色\n内容更新一" });
      const w2 = store.writeIdentity(workspaceId, { identityMarkdown: "# 角色\n内容更新二" });
      assert.equal(w1.publicFieldsChanged, false);
      assert.equal(w2.publicFieldsChanged, false);
      const meta = readWorkspaceMeta(store.layout, workspaceId)!;
      assert.equal(meta.identityRevision, 0);
      assert.equal(meta.revision, 2); // 每次写入 revision 照常 +1
      assert.deepEqual(store.repairProjections().repaired, []);
      assert.equal(auditEvents(store, "projection-repair"), 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("公开字段未实际变化（写入同值）不递增 identityRevision", () => {
    const { root, store, project } = makeStore();
    try {
      const { workspaceId } = resolveWorkspaceOrThrow(store, project);
      const before = readWorkspaceMeta(store.layout, workspaceId)!;
      const write = store.writeIdentity(workspaceId, { agentName: before.agentName });
      assert.equal(write.publicFieldsChanged, false);
      assert.equal(write.meta.identityRevision, before.identityRevision);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("正常两步：workspace 写入 → Registry 投影，sourceRevision＝identityRevision，公开目录同步", () => {
    const { root, store, project } = makeStore();
    try {
      const { workspaceId } = resolveWorkspaceOrThrow(store, project);
      store.updateIdentity(workspaceId, { agentName: "board-agent", publicRole: "硬件部署" });
      const meta = readWorkspaceMeta(store.layout, workspaceId)!;
      assert.equal(meta.identityRevision, 1);
      const entry = store.load().workspaces[workspaceId]!;
      assert.equal(entry.agentName, "board-agent");
      assert.equal(entry.publicRole, "硬件部署");
      assert.equal(entry.sourceRevision, 1);
      const projection = store.loadPublicAgents()!;
      assert.equal(projection.agents[0]!.agentName, "board-agent");
      // 已一致时重复投影零写入（revision 不变）。
      const revisionBefore = store.load().revision;
      store.projectIdentity(workspaceId);
      assert.equal(store.load().revision, revisionBefore);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("projection-repair（§9.4 第 4 条）", () => {
  it("崩溃点：第一步完成后子进程被 SIGKILL → 加载时以 workspace 为权威重放，幂等＋审计一次", () => {
    const { root, store, project } = makeStore();
    try {
      const { workspaceId } = resolveWorkspaceOrThrow(store, project);
      const storeUrl = new URL("../../src/storage/registry/registry-store.ts", import.meta.url).href;
      // 真子进程执行两步协议第一步（持 workspace 锁写 workspace.json），
      // 随后 SIGKILL 自身——第二步（Registry 投影）永不发生。
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `import { RegistryStore } from ${JSON.stringify(storeUrl)};
           const store = new RegistryStore(process.argv[1], { lockWaitMs: 15_000 });
           store.writeIdentity(process.argv[2], { agentName: "crashed-agent", publicRole: "第一步后崩溃" });
           process.kill(process.pid, "SIGKILL");`,
          store.layout.storageRoot,
          workspaceId,
        ],
        { encoding: "utf-8" },
      );
      assert.equal(child.signal, "SIGKILL", child.stderr);

      // 失配现场：workspace 权威已前进，Registry 投影停留在旧值。
      const meta = readWorkspaceMeta(store.layout, workspaceId)!;
      assert.equal(meta.identityRevision, 1);
      const stale = store.load().workspaces[workspaceId]!;
      assert.equal(stale.sourceRevision, 0);
      assert.notEqual(stale.agentName, "crashed-agent");

      // 加载／doctor 路径：以 workspace 为权威重放投影＋审计。
      const repair = store.repairProjections();
      assert.deepEqual(repair.repaired, [workspaceId]);
      const repaired = store.load().workspaces[workspaceId]!;
      assert.equal(repaired.agentName, "crashed-agent");
      assert.equal(repaired.publicRole, "第一步后崩溃");
      assert.equal(repaired.sourceRevision, 1);
      assert.equal(store.loadPublicAgents()!.agents[0]!.agentName, "crashed-agent");
      assert.equal(auditEvents(store, "projection-repair"), 1);

      // 幂等：重复检测同一失配只产生一次有效重放。
      assert.deepEqual(store.repairProjections().repaired, []);
      assert.equal(auditEvents(store, "projection-repair"), 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("公开字段被 out-of-band 改写但 identityRevision 相同时，仍按 workspace 权威修复", () => {
    const { root, store, project } = makeStore();
    try {
      const { workspaceId } = resolveWorkspaceOrThrow(store, project);
      // 模拟 Registry 端字段漂移（例如手工编辑 workspaces.json）。
      store.update((doc) => ({
        doc: {
          ...doc,
          workspaces: {
            ...doc.workspaces,
            [workspaceId]: { ...doc.workspaces[workspaceId]!, agentName: "tampered" },
          },
        },
        audit: [],
      }));
      const repair = store.repairProjections();
      assert.deepEqual(repair.repaired, [workspaceId]);
      const meta = readWorkspaceMeta(store.layout, workspaceId)!;
      assert.equal(store.load().workspaces[workspaceId]!.agentName, meta.agentName);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("workspace.json 缺失时跳过修复（无权威可重放），不误改 Registry", () => {
    const { root, store, project } = makeStore();
    try {
      const { workspaceId } = resolveWorkspaceOrThrow(store, project);
      fs.rmSync(store.layout.workspaceMetaPath(workspaceId));
      assert.deepEqual(store.repairProjections().repaired, []);
      assert.ok(store.load().workspaces[workspaceId]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("writeWorkspaceIdentity §9.1 夺锁 fence（防丢更新回归）", () => {
  it("身份写事务中途被夺锁：放弃写入，peer 的 IDENTITY.md／公开字段不被覆盖", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-identity-fence-"));
    try {
      const storageRoot = path.join(root, "storage");
      const project = path.join(root, "proj");
      fs.mkdirSync(project);
      const { victim, peer } = stealableCoordinators(registryLayout(storageRoot).locksDbPath);

      const peerStore = new RegistryStore(storageRoot, { lockCoordinator: peer, lockWaitMs: 15_000 });
      const { workspaceId } = resolveWorkspaceOrThrow(peerStore, project);
      peerStore.updateIdentity(workspaceId, { identityMarkdown: "# BASE\n", displayName: "Base" });
      const baseRev = readWorkspaceMeta(peerStore.layout, workspaceId)!.revision;

      const victimStore = new RegistryStore(storageRoot, {
        lockCoordinator: victim,
        lockWaitMs: 15_000,
      });
      // writeWorkspaceIdentity 无自带内容 CAS：fence 是其唯一防丢更新护栏。
      // 在 fence 的 isCurrentOwner 探测点注入一次 peer 夺锁提交
      // （IDENTITY.md = PEER-COMMITTED，displayName = PeerWins），随后真实
      // isCurrentOwner 因租约已被夺走返回 false → fence 触发、victim 放弃。
      const realIsOwner = victim.isCurrentOwner.bind(victim);
      let fired = false;
      (victim as unknown as { isCurrentOwner: (k: string, t: string) => boolean }).isCurrentOwner = (
        key,
        token,
      ) => {
        if (!fired) {
          fired = true;
          peerStore.updateIdentity(workspaceId, {
            identityMarkdown: "# PEER-COMMITTED\n",
            displayName: "PeerWins",
          });
        }
        return realIsOwner(key, token);
      };

      assert.throws(
        () =>
          victimStore.writeIdentity(workspaceId, {
            identityMarkdown: "# VICTIM-LATE\n",
            displayName: "VictimLate",
          }),
        /taken over|§9\.1/,
        "被夺锁的身份写必须抛错放弃",
      );
      assert.ok(fired, "注入的 peer 提交必须已发生");

      // 核心不变量：peer 的 IDENTITY.md 与公开字段未被 victim 覆盖。
      const idPath = path.join(victimStore.layout.workspaceDir(workspaceId), "IDENTITY.md");
      assert.equal(
        fs.readFileSync(idPath, "utf-8"),
        "# PEER-COMMITTED\n",
        "peer 已提交的 IDENTITY.md 绝不能被覆盖",
      );
      const meta = readWorkspaceMeta(victimStore.layout, workspaceId)!;
      assert.equal(meta.displayName, "PeerWins");
      assert.equal(meta.revision, baseRev + 1, "revision 停在 peer 的写入（未被 victim 覆写）");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
