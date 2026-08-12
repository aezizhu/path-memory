/**
 * `/memory-rebind` dry-run／confirm 核心逻辑测试（§6.2 第 8 步／§6.10）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  planRebind,
  confirmRebind,
  applyRebindToDocument,
  rebindConfirmationRequest,
} from "../../src/core/services/resolver-rebind.js";
import { asWorkspaceId } from "../../src/core/domain/ids.js";
import type {
  RegistryDocument,
  ResolverEnv,
} from "../../src/core/domain/registry-types.js";
import type { WorkspaceIdentity } from "../../src/core/domain/workspace-identity.js";
import type { ConfirmationPort } from "../../src/core/ports/confirmation-port.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";

const ID_A = asWorkspaceId("aaaaaaaa-1111-4111-8111-111111111111")!;
const ID_B = asWorkspaceId("bbbbbbbb-2222-4222-8222-222222222222")!;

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

const env: ResolverEnv = {
  canonicalize: (p) => p,
  homedir: () => "/home/u",
  pathExists: (p) => p !== "/gone",
  fsIdentityOf: () => null,
  gitRootOf: () => null,
  gitRemoteHashOf: () => null,
};

describe("planRebind（dry-run，零写入）", () => {
  const doc: RegistryDocument = {
    schemaVersion: 1,
    revision: 7,
    workspaces: {
      [ID_A]: entry("/old/place", { aliases: ["/ancient/place"] }),
      [ID_B]: entry("/other/bound"),
    },
  };

  it("生成完整变更描述：canonical 迁移、旧路径入 aliases、CAS 基准", () => {
    const result = planRebind(doc, ID_A, "/new/place", env);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("unreachable");
    assert.deepEqual(result.plan, {
      workspaceId: ID_A,
      fromPath: "/old/place",
      toPath: "/new/place",
      aliasesAfter: ["/ancient/place", "/old/place"],
      baseRegistryRevision: 7,
    });
  });

  it("workspace 不存在／目标路径缺失／目标已绑定他人 → 显式拒绝", () => {
    const missing = planRebind(doc, asWorkspaceId("cccccccc-3333-4333-8333-333333333333")!, "/new/place", env);
    assert.deepEqual(missing, { ok: false, reason: "workspace-not-found" });

    const gone = planRebind(doc, ID_A, "/gone", env);
    assert.deepEqual(gone, { ok: false, reason: "target-path-missing" });

    const bound = planRebind(doc, ID_A, "/other/bound", env);
    assert.deepEqual(bound, { ok: false, reason: "target-path-already-bound", boundTo: ID_B });
  });
});

describe("confirmRebind（fail-closed 契约）", () => {
  const plan = {
    workspaceId: ID_A,
    fromPath: "/old/place",
    toPath: "/new/place",
    aliasesAfter: ["/old/place"],
    baseRegistryRevision: 7,
  };

  it("无 ConfirmationPort＝denied(non-interactive)", async () => {
    const decision = await confirmRebind(plan, null);
    assert.deepEqual(decision, { outcome: "denied", reason: "non-interactive" });
  });

  it("port 异常按 denied 处理，绝不静默视为同意", async () => {
    const throwing: ConfirmationPort = {
      confirm: () => Promise.reject(new Error("ui crashed")),
    };
    const decision = await confirmRebind(plan, throwing);
    assert.equal(decision.outcome, "denied");
  });

  it("批准路径透传 approved；确认请求携带 action=rebind＋diff", async () => {
    let seen: unknown = null;
    const approving: ConfirmationPort = {
      confirm: (request) => {
        seen = request;
        return Promise.resolve({ outcome: "approved" });
      },
    };
    const decision = await confirmRebind(plan, approving);
    assert.deepEqual(decision, { outcome: "approved" });
    const request = seen as ReturnType<typeof rebindConfirmationRequest>;
    assert.equal(request.action, "rebind");
    assert.ok(request.diff.includes("/old/place"));
    assert.ok(request.diff.includes("/new/place"));
  });
});

describe("applyRebindToDocument（CAS＋现状复核）", () => {
  const doc: RegistryDocument = {
    schemaVersion: 1,
    revision: 7,
    workspaces: { [ID_A]: entry("/old/place") },
  };
  const updates = { fsIdentity: { device: 3, inode: 9 }, lastSeenAt: "2026-08-11T12:00:00+08:00" };

  it("revision 失配拒绝（他人已写入）", () => {
    const result = applyRebindToDocument(
      { ...doc, revision: 8 },
      { workspaceId: ID_A, fromPath: "/old/place", toPath: "/new/place", aliasesAfter: ["/old/place"], baseRegistryRevision: 7 },
      updates,
    );
    assert.deepEqual(result, { ok: false, reason: "revision-mismatch", currentRevision: 8 });
  });

  it("canonical path 已被并发变更时拒绝", () => {
    const result = applyRebindToDocument(
      doc,
      { workspaceId: ID_A, fromPath: "/stale/expectation", toPath: "/new/place", aliasesAfter: [], baseRegistryRevision: 7 },
      updates,
    );
    assert.deepEqual(result, { ok: false, reason: "canonical-path-changed", currentPath: "/old/place" });
  });

  it("成功应用：canonicalPath／aliases／fsIdentity／lastSeenAt 更新", () => {
    const result = applyRebindToDocument(
      doc,
      { workspaceId: ID_A, fromPath: "/old/place", toPath: "/new/place", aliasesAfter: ["/old/place"], baseRegistryRevision: 7 },
      updates,
    );
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("unreachable");
    const next = result.document.workspaces[ID_A]!;
    assert.equal(next.canonicalPath, "/new/place");
    assert.deepEqual(next.aliases, ["/old/place"]);
    assert.deepEqual(next.fsIdentity, updates.fsIdentity);
    assert.equal(next.lastSeenAt, updates.lastSeenAt);
  });
});

describe("RegistryStore.applyRebind（端到端：锁内 CAS＋审计）", () => {
  it("dry-run 基准过期时拒绝且零写入", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-rebind-test-"));
    try {
      const storage = path.join(root, "storage");
      const oldPath = path.join(root, "proj-old");
      const newPath = path.join(root, "proj-new");
      fs.mkdirSync(oldPath);
      const store = new RegistryStore(storage, { lockWaitMs: 15_000 });
      const resolved = resolveWorkspaceOrThrow(store, oldPath);
      fs.renameSync(oldPath, newPath);

      const plan = planRebind(store.load(), resolved.workspaceId, newPath, store.env);
      assert.equal(plan.ok, true);
      if (!plan.ok) throw new Error("unreachable");
      // 计划生成后另一写入者 bump revision（触达即写）。
      store.update((doc) => ({ doc, audit: [] }));
      const result = store.applyRebind(plan.plan);
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("unreachable");
      assert.equal(result.reason, "revision-mismatch");
      // 未应用：canonicalPath 未变。
      assert.equal(
        store.load().workspaces[resolved.workspaceId]!.canonicalPath,
        plan.plan.fromPath,
      );

      // 重新 dry-run 后成功，审计留下 rebind 事件。
      const fresh = planRebind(store.load(), resolved.workspaceId, newPath, store.env);
      assert.equal(fresh.ok, true);
      if (!fresh.ok) throw new Error("unreachable");
      const applied = store.applyRebind(fresh.plan);
      assert.equal(applied.ok, true);
      const auditFiles = fs.readdirSync(store.layout.auditDir);
      const auditLines = auditFiles.flatMap((f) =>
        fs
          .readFileSync(path.join(store.layout.auditDir, f), "utf-8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { event: string }),
      );
      assert.equal(auditLines.filter((l) => l.event === "rebind").length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
