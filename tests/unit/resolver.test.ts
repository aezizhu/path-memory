/**
 * Workspace Resolver 纯算法测试（02-架构方案 §6.2 五级匹配）。
 * 用 fake ResolverEnv 精确控制文件系统／Git 观测值；真实文件系统路径的
 * 端到端覆盖见 tests/unit/registry-store.test.ts。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveWorkspaceMatch, EMPTY_REMOTE_HASH } from "../../src/core/services/resolver.js";
import { asWorkspaceId } from "../../src/core/domain/ids.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import type {
  RegistryDocument,
  ResolverEnv,
} from "../../src/core/domain/registry-types.js";
import type { FsIdentity, WorkspaceIdentity } from "../../src/core/domain/workspace-identity.js";

const ID_A = asWorkspaceId("11111111-1111-4111-8111-111111111111")!;
const ID_B = asWorkspaceId("22222222-2222-4222-8222-222222222222")!;
const ID_C = asWorkspaceId("33333333-3333-4333-8333-333333333333")!;

function entry(canonicalPath: string, overrides: Partial<WorkspaceIdentity> = {}): WorkspaceIdentity {
  return {
    canonicalPath,
    aliases: [],
    fsIdentity: null,
    gitIdentity: null,
    agentName: "agent",
    sourceRevision: 0,
    displayName: "agent",
    publicRole: "",
    createdAt: "2026-08-11T00:00:00+08:00",
    lastSeenAt: "2026-08-11T00:00:00+08:00",
    state: "active",
    ...overrides,
  };
}

function doc(workspaces: Record<string, WorkspaceIdentity>): RegistryDocument {
  return { schemaVersion: 1, revision: 1, workspaces };
}

/** fake 环境：canonicalize 恒等（输入已按 canonical 形式给出）。 */
function fakeEnv(overrides: Partial<ResolverEnv> & {
  existing?: Set<string>;
  identities?: Map<string, FsIdentity>;
} = {}): ResolverEnv {
  const existing = overrides.existing ?? new Set<string>();
  const identities = overrides.identities ?? new Map<string, FsIdentity>();
  return {
    canonicalize: overrides.canonicalize ?? ((p) => p),
    pathExists: overrides.pathExists ?? ((p) => existing.has(p)),
    fsIdentityOf: overrides.fsIdentityOf ?? ((p) => identities.get(p) ?? null),
    gitRootOf: overrides.gitRootOf ?? (() => null),
    gitRemoteHashOf: overrides.gitRemoteHashOf ?? (() => null),
  };
}

describe("resolveWorkspaceMatch (§6.2 五级匹配)", () => {
  it("exact：canonical path 完全一致直接命中", () => {
    const d = doc({ [ID_A]: entry("/proj/alpha") });
    const match = resolveWorkspaceMatch("/proj/alpha", d, fakeEnv({ existing: new Set(["/proj/alpha"]) }));
    assert.deepEqual(match, { kind: "exact", workspaceId: ID_A, rootPath: "/proj/alpha" });
  });

  it("ancestor：选择最近的已注册祖先", () => {
    const d = doc({
      [ID_A]: entry("/proj"),
      [ID_B]: entry("/proj/alpha"),
    });
    const match = resolveWorkspaceMatch(
      "/proj/alpha/src/deep",
      d,
      fakeEnv({ existing: new Set(["/proj", "/proj/alpha"]) }),
    );
    assert.equal(match.kind, "ancestor");
    assert.equal((match as { workspaceId: WorkspaceId }).workspaceId, ID_B);
    assert.equal((match as { rootPath: string }).rootPath, "/proj/alpha");
  });

  it("ancestor 边界：/a/b 不得匹配 /a/bc 下的 cwd", () => {
    const d = doc({ [ID_A]: entry("/a/b") });
    const match = resolveWorkspaceMatch("/a/bc/src", d, fakeEnv({ existing: new Set(["/a/b"]) }));
    assert.equal(match.kind, "new");
  });

  it("fs-identity：唯一 inode 候选＋旧路径失效＝同卷 rename 命中", () => {
    const fsId = { device: 1, inode: 42 };
    const d = doc({ [ID_A]: entry("/proj/old", { fsIdentity: fsId }) });
    const match = resolveWorkspaceMatch(
      "/proj/renamed",
      d,
      fakeEnv({
        existing: new Set(["/proj/renamed"]), // 旧路径 /proj/old 已不存在
        identities: new Map([["/proj/renamed", fsId]]),
      }),
    );
    assert.deepEqual(match, {
      kind: "fs-identity",
      workspaceId: ID_A,
      rootPath: "/proj/renamed",
      staleRegisteredPath: "/proj/old",
    });
  });

  it("fs-identity 多候选＝ambiguous → new＋proposal，不自动合并", () => {
    const fsId = { device: 1, inode: 42 };
    const d = doc({
      [ID_A]: entry("/proj/gone-a", { fsIdentity: fsId }),
      [ID_B]: entry("/proj/gone-b", { fsIdentity: fsId }),
    });
    const match = resolveWorkspaceMatch(
      "/proj/renamed",
      d,
      fakeEnv({
        existing: new Set(["/proj/renamed"]),
        identities: new Map([["/proj/renamed", fsId]]),
      }),
    );
    assert.equal(match.kind, "new");
    assert.equal(match.kind === "new" && match.rebindProposal?.reason, "ambiguous-fs-identity");
    assert.equal(match.kind === "new" && match.rebindProposal?.candidates.length, 2);
  });

  it("fs-identity：旧路径仍健在（inode 一致）时不劫持——留在后续步骤", () => {
    const fsId = { device: 1, inode: 42 };
    const d = doc({ [ID_A]: entry("/proj/alive", { fsIdentity: fsId }) });
    const match = resolveWorkspaceMatch(
      "/mnt/other",
      d,
      fakeEnv({
        existing: new Set(["/proj/alive", "/mnt/other"]),
        identities: new Map([
          ["/mnt/other", fsId],
          ["/proj/alive", fsId],
        ]),
      }),
    );
    assert.equal(match.kind, "new");
  });

  it("git-root：候选 root（Git top-level）已注册时命中", () => {
    const d = doc({ [ID_A]: entry("/repo") });
    // /scratch/link 不在 /repo 下（非祖先关系），但其 git root 是已注册的 /repo。
    const match = resolveWorkspaceMatch(
      "/scratch/link",
      d,
      fakeEnv({
        existing: new Set(["/repo", "/scratch/link"]),
        gitRootOf: () => "/repo",
      }),
    );
    assert.deepEqual(match, { kind: "git-root", workspaceId: ID_A, rootPath: "/repo" });
  });

  it("new：无任何命中时候选 root＝Git root（优先）否则 cwd", () => {
    const withGit = resolveWorkspaceMatch(
      "/repo/sub",
      doc({}),
      fakeEnv({ existing: new Set(["/repo", "/repo/sub"]), gitRootOf: () => "/repo" }),
    );
    assert.equal(withGit.kind, "new");
    assert.equal(withGit.kind === "new" && withGit.rootPath, "/repo");

    const noGit = resolveWorkspaceMatch("/plain/dir", doc({}), fakeEnv({ existing: new Set(["/plain/dir"]) }));
    assert.equal(noGit.kind, "new");
    assert.equal(noGit.kind === "new" && noGit.rootPath, "/plain/dir");
  });

  it("复制检测：remote 摘要相同＋旧路径健在 → new＋git-remote-match proposal（copy 不继承私有记忆）", () => {
    const hash = "sha256:deadbeef";
    const d = doc({
      [ID_A]: entry("/proj/original", { gitIdentity: { root: "/proj/original", remoteHash: hash } }),
    });
    const match = resolveWorkspaceMatch(
      "/backup/copy",
      d,
      fakeEnv({
        existing: new Set(["/proj/original", "/backup/copy"]),
        gitRootOf: (p) => p,
        gitRemoteHashOf: () => hash,
      }),
    );
    assert.equal(match.kind, "new");
    if (match.kind !== "new") throw new Error("unreachable");
    assert.equal(match.rebindProposal?.reason, "git-remote-match");
    assert.deepEqual(match.rebindProposal?.candidates, [
      { workspaceId: ID_A, registeredPath: "/proj/original", registeredPathExists: true, via: "git-remote" },
    ]);
  });

  it("跨卷 move 线索：remote 摘要相同＋旧路径消失＋inode 不同 → proposal 标注 registeredPathExists=false", () => {
    const hash = "sha256:cafef00d";
    const d = doc({
      [ID_A]: entry("/vol1/proj", {
        gitIdentity: { root: "/vol1/proj", remoteHash: hash },
        fsIdentity: { device: 1, inode: 7 },
      }),
    });
    const match = resolveWorkspaceMatch(
      "/vol2/proj",
      d,
      fakeEnv({
        existing: new Set(["/vol2/proj"]),
        identities: new Map([["/vol2/proj", { device: 2, inode: 99 }]]),
        gitRootOf: (p) => p,
        gitRemoteHashOf: () => hash,
      }),
    );
    assert.equal(match.kind, "new");
    if (match.kind !== "new") throw new Error("unreachable");
    assert.equal(match.rebindProposal?.candidates[0]?.registeredPathExists, false);
  });

  it("无 remote 仓库（哨兵摘要）不参与复制检测", () => {
    const d = doc({
      [ID_A]: entry("/proj/a", { gitIdentity: { root: "/proj/a", remoteHash: EMPTY_REMOTE_HASH } }),
    });
    const match = resolveWorkspaceMatch(
      "/proj/b",
      d,
      fakeEnv({
        existing: new Set(["/proj/a", "/proj/b"]),
        gitRootOf: (p) => p,
        gitRemoteHashOf: () => EMPTY_REMOTE_HASH,
      }),
    );
    assert.equal(match.kind, "new");
    assert.equal(match.kind === "new" && match.rebindProposal, null);
  });

  it("同名异路径项目互不干扰（不得依赖 basename 复用）", () => {
    const d = doc({
      [ID_A]: entry("/clients/x/proj"),
      [ID_C]: entry("/clients/y/proj"),
    });
    const match = resolveWorkspaceMatch(
      "/clients/z/proj",
      d,
      fakeEnv({ existing: new Set(["/clients/x/proj", "/clients/y/proj", "/clients/z/proj"]) }),
    );
    assert.equal(match.kind, "new");
    assert.equal(match.kind === "new" && match.rebindProposal, null);
  });

  it("损坏的非 UUID 键被跳过，不影响其余解析", () => {
    const d: RegistryDocument = {
      schemaVersion: 1,
      revision: 1,
      workspaces: { "not-a-uuid": entry("/proj/alpha"), [ID_A]: entry("/proj/beta") },
    };
    const match = resolveWorkspaceMatch("/proj/beta", d, fakeEnv({ existing: new Set(["/proj/beta"]) }));
    assert.equal(match.kind, "exact");
    assert.equal(match.kind === "exact" && match.workspaceId, ID_A);
  });
});
