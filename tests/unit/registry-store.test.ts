/**
 * RegistryStore 真实文件系统测试（03 Phase 3 必测边界）：
 * 中文路径／空格／大小写／symlink／子目录／git worktree／同名异路径／
 * 同卷 rename／copy／路径消失重建；CAS、原子写、公开投影与审计。
 * 全部路径落在 os.tmpdir 沙箱，绝不触真实 ~/.pi/agent。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RegistryStore,
  RegistryConflictError,
  RegistryCorruptError,
} from "../../src/storage/registry/registry-store.js";
import { canonicalizePath, gitRootOfPath, gitRemoteHashOfRoot } from "../../src/storage/registry/resolver-env.js";
import { atomicWriteFileSync, appendAuditLineSync } from "../../src/storage/registry/atomic-file.js";
import { planRebind } from "../../src/core/services/resolver-rebind.js";

function makeSandbox(): { root: string; storage: string; projects: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-registry-test-"));
  const storage = path.join(root, "storage");
  const projects = path.join(root, "projects");
  fs.mkdirSync(projects, { recursive: true });
  return { root, storage, projects };
}

function newStore(storage: string): RegistryStore {
  return new RegistryStore(storage, { lockWaitMs: 15_000 });
}

/** 建一个带 remote 的最小 .git（纯文件模拟，不依赖 git 可执行文件）。 */
function fakeGitRepo(dir: string, remoteUrl: string): void {
  const gitDir = path.join(dir, ".git");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(
    path.join(gitDir, "config"),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remoteUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );
}

describe("RegistryStore（Phase 3 必测边界）", () => {
  it("中文＋空格路径：注册后重启稳定命中同 UUID", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "记忆 系统 测试项目");
      fs.mkdirSync(project);
      const store = newStore(storage);
      const first = store.resolveAndRegister(project);
      assert.equal(first.isNew, true);
      assert.equal(first.matchedBy, "new");
      // 模拟重启：全新 store 实例再次解析。
      const second = newStore(storage).resolveAndRegister(project);
      assert.equal(second.isNew, false);
      assert.equal(second.matchedBy, "exact");
      assert.equal(second.workspaceId, first.workspaceId);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("尾斜杠与相对段不产生第二个 workspace", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "proj");
      fs.mkdirSync(project);
      const store = newStore(storage);
      const a = store.resolveAndRegister(project);
      const b = store.resolveAndRegister(`${project}${path.sep}`);
      const c = store.resolveAndRegister(path.join(project, "..", "proj"));
      assert.equal(b.workspaceId, a.workspaceId);
      assert.equal(c.workspaceId, a.workspaceId);
      assert.equal(Object.keys(store.load().workspaces).length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("大小写差异路径在大小写不敏感卷上命中同 UUID", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "CaseSense");
      fs.mkdirSync(project);
      const variant = path.join(projects, "casesense");
      if (!fs.existsSync(variant)) {
        // 大小写敏感卷：变体路径不存在，本边界不适用（macOS APFS 默认不敏感）。
        return;
      }
      const store = newStore(storage);
      const a = store.resolveAndRegister(project);
      const b = store.resolveAndRegister(variant);
      assert.equal(b.workspaceId, a.workspaceId);
      assert.equal(b.matchedBy, "exact");
      assert.equal(Object.keys(store.load().workspaces).length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("symlink 指向同目录：经 symlink 进入命中同 UUID", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const real = path.join(projects, "real-proj");
      const link = path.join(projects, "link-proj");
      fs.mkdirSync(real);
      fs.symlinkSync(real, link);
      const store = newStore(storage);
      const a = store.resolveAndRegister(real);
      const b = store.resolveAndRegister(link);
      assert.equal(b.workspaceId, a.workspaceId);
      assert.equal(b.matchedBy, "exact");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("子目录进入：nearest ancestor 命中，root 指向注册根", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "proj");
      const deep = path.join(project, "src", "nested", "deep");
      fs.mkdirSync(deep, { recursive: true });
      const store = newStore(storage);
      const a = store.resolveAndRegister(project);
      const b = store.resolveAndRegister(deep);
      assert.equal(b.workspaceId, a.workspaceId);
      assert.equal(b.matchedBy, "ancestor");
      assert.equal(b.rootPath, canonicalizePath(project));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("同名但不同路径的项目各得其 UUID（无 basename collision）", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const p1 = path.join(projects, "client-a", "board");
      const p2 = path.join(projects, "client-b", "board");
      fs.mkdirSync(p1, { recursive: true });
      fs.mkdirSync(p2, { recursive: true });
      const store = newStore(storage);
      const a = store.resolveAndRegister(p1);
      const b = store.resolveAndRegister(p2);
      assert.notEqual(a.workspaceId, b.workspaceId);
      assert.equal(Object.keys(store.load().workspaces).length, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("同卷 rename：fs-identity 命中同 UUID＋needsRebindConfirmation，confirm 后 exact", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const oldPath = path.join(projects, "before-rename");
      const newPath = path.join(projects, "after-rename");
      fs.mkdirSync(oldPath);
      const store = newStore(storage);
      const original = store.resolveAndRegister(oldPath);

      fs.renameSync(oldPath, newPath);
      const moved = store.resolveAndRegister(newPath);
      assert.equal(moved.workspaceId, original.workspaceId);
      assert.equal(moved.matchedBy, "fs-identity");
      assert.equal(moved.needsRebindConfirmation, true);
      assert.equal(moved.rebindProposal?.reason, "fs-identity-moved");
      // 未确认前 Registry 不被改写。
      const beforeConfirm = store.load().workspaces[original.workspaceId]!;
      assert.equal(beforeConfirm.canonicalPath, canonicalizePath(oldPath));

      // /memory-rebind dry-run → confirm。
      const plan = planRebind(store.load(), original.workspaceId, newPath, store.env);
      assert.equal(plan.ok, true);
      if (!plan.ok) throw new Error("unreachable");
      const applied = store.applyRebind(plan.plan);
      assert.equal(applied.ok, true);

      const after = store.load().workspaces[original.workspaceId]!;
      assert.equal(after.canonicalPath, canonicalizePath(newPath));
      assert.ok(after.aliases.includes(canonicalizePath(oldPath)));
      const reResolved = store.resolveAndRegister(newPath);
      assert.equal(reResolved.matchedBy, "exact");
      assert.equal(reResolved.workspaceId, original.workspaceId);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("copy（模拟跨卷复制）：新 UUID＋git-remote-match proposal，不继承私有记忆", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const original = path.join(projects, "origin-proj");
      const copy = path.join(projects, "copied-proj");
      fs.mkdirSync(original);
      fakeGitRepo(original, "git@github.com:user/proj.git");
      const store = newStore(storage);
      const first = store.resolveAndRegister(original);

      fs.cpSync(original, copy, { recursive: true });
      const second = store.resolveAndRegister(copy);
      assert.notEqual(second.workspaceId, first.workspaceId);
      assert.equal(second.isNew, true);
      assert.equal(second.rebindProposal?.reason, "git-remote-match");
      assert.deepEqual(
        second.rebindProposal?.candidates.map((c) => [c.workspaceId, c.registeredPathExists]),
        [[first.workspaceId, true]],
      );
      // copy 的 workspace 目录是全新骨架，与原 workspace 目录无关。
      assert.notEqual(store.layout.workspaceDir(second.workspaceId), store.layout.workspaceDir(first.workspaceId));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("路径消失后重建：exact 命中同 UUID，fsIdentity 刷新", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "phoenix");
      fs.mkdirSync(project);
      const store = newStore(storage);
      const first = store.resolveAndRegister(project);
      const beforeIdentity = store.load().workspaces[first.workspaceId]!.fsIdentity;
      assert.ok(beforeIdentity);

      fs.rmSync(project, { recursive: true, force: true });
      fs.mkdirSync(project);
      const second = store.resolveAndRegister(project);
      assert.equal(second.workspaceId, first.workspaceId);
      assert.equal(second.matchedBy, "exact");
      const afterIdentity = store.load().workspaces[first.workspaceId]!.fsIdentity;
      assert.ok(afterIdentity);
      // inode 几乎必然变化；若系统罕见复用 inode，身份不受影响。
      if (afterIdentity!.inode !== beforeIdentity!.inode) {
        assert.notDeepEqual(afterIdentity, beforeIdentity);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("git worktree：worktree 得到独立 workspace，其子目录归属 worktree 而非主仓", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const main = path.join(projects, "main-repo");
      const wt = path.join(projects, "feature-wt");
      fs.mkdirSync(main, { recursive: true });
      fakeGitRepo(main, "git@github.com:user/wt-proj.git");
      // 模拟 `git worktree add`：.git 文件 → gitdir，gitdir 内 commondir 指回主仓。
      const wtGitDir = path.join(main, ".git", "worktrees", "feature-wt");
      fs.mkdirSync(wtGitDir, { recursive: true });
      fs.writeFileSync(path.join(wtGitDir, "commondir"), "../..\n");
      fs.mkdirSync(path.join(wt, "src"), { recursive: true });
      fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGitDir}\n`);

      // 纯文件 Git 探测：worktree root 是 worktree 自身，remote 摘要与主仓一致。
      assert.equal(gitRootOfPath(path.join(wt, "src")), canonicalizePath(wt));
      assert.equal(gitRemoteHashOfRoot(wt), gitRemoteHashOfRoot(main));

      const store = newStore(storage);
      const mainResolved = store.resolveAndRegister(main);
      const wtResolved = store.resolveAndRegister(wt);
      assert.notEqual(wtResolved.workspaceId, mainResolved.workspaceId);
      assert.equal(wtResolved.isNew, true);
      // remote 相同只产生 proposal，绝不自动合并。
      assert.equal(wtResolved.rebindProposal?.reason, "git-remote-match");

      const sub = store.resolveAndRegister(path.join(wt, "src"));
      assert.equal(sub.workspaceId, wtResolved.workspaceId);
      assert.equal(sub.matchedBy, "ancestor");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("Registry revision CAS：锁外写入者抢先时保存报 RegistryConflictError", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "cas-proj");
      fs.mkdirSync(project);
      const store = newStore(storage);
      store.resolveAndRegister(project);
      assert.throws(
        () =>
          store.update((doc) => {
            // 模拟无锁的 out-of-band 写入者在 load 与 save 之间改写文件。
            const hijacked = { ...doc, revision: doc.revision + 5 };
            fs.writeFileSync(store.layout.workspacesJsonPath, JSON.stringify(hijacked));
            return { doc, audit: [] };
          }),
        RegistryConflictError,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("workspaces.json 损坏＝显式报错，绝不折叠为空 Registry", () => {
    const { root, storage } = makeSandbox();
    try {
      const store = newStore(storage);
      fs.mkdirSync(path.dirname(store.layout.workspacesJsonPath), { recursive: true });
      fs.writeFileSync(store.layout.workspacesJsonPath, "{ not json !!");
      assert.throws(() => store.load(), RegistryCorruptError);
      fs.writeFileSync(store.layout.workspacesJsonPath, JSON.stringify({ schemaVersion: 99, revision: 0, workspaces: {} }));
      assert.throws(() => store.load(), RegistryCorruptError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("public-agents.json：写事务同锁期重建；仅公开字段；缺失时 repair 重建", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "public-proj");
      fs.mkdirSync(project);
      const store = newStore(storage);
      const resolved = store.resolveAndRegister(project);

      const projection = store.loadPublicAgents();
      assert.ok(projection);
      assert.equal(projection!.registryRevision, store.load().revision);
      assert.equal(projection!.agents.length, 1);
      const agent = projection!.agents[0]! as unknown as Record<string, unknown>;
      assert.equal(agent["workspaceId"], resolved.workspaceId);
      // canonical path 与 aliases 不进入公开投影（§6.3）。
      assert.equal("canonicalPath" in agent, false);
      assert.equal("aliases" in agent, false);

      fs.rmSync(store.layout.publicAgentsJsonPath);
      store.repairProjections();
      assert.ok(store.loadPublicAgents());
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("原子写：0600 temp 清理干净、回读校验、审计 O_APPEND 单行", () => {
    const { root, storage } = makeSandbox();
    try {
      fs.mkdirSync(storage, { recursive: true });
      const target = path.join(storage, "atomic-target.json");
      const result = atomicWriteFileSync(target, '{"ok":true}\n');
      assert.equal(result.durability, "full");
      assert.equal(fs.readFileSync(target, "utf-8"), '{"ok":true}\n');
      const leftovers = fs.readdirSync(storage).filter((f) => f.includes(".tmp-"));
      assert.deepEqual(leftovers, []);

      const auditDir = path.join(storage, "audit");
      appendAuditLineSync(auditDir, { event: "test-event", detail: "x" });
      appendAuditLineSync(auditDir, { event: "test-event-2" });
      const files = fs.readdirSync(auditDir);
      assert.equal(files.length, 1);
      assert.match(files[0]!, /^\d{4}-\d{2}\.jsonl$/);
      const lines = fs
        .readFileSync(path.join(auditDir, files[0]!), "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(lines.length, 2);
      assert.equal(lines[0]!["event"], "test-event");
      assert.match(String(lines[0]!["ts"]), /\+08:00$/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("业务项目目录零新增文件（存储只落 storageRoot）", () => {
    const { root, storage, projects } = makeSandbox();
    try {
      const project = path.join(projects, "clean-proj");
      fs.mkdirSync(project);
      const before = fs.readdirSync(project);
      newStore(storage).resolveAndRegister(project);
      assert.deepEqual(fs.readdirSync(project), before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
