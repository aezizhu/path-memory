/**
 * export 禁写根构建回归测试（High finding：stale 禁止根条目毒化 export）。
 *
 * 修复策略是"stale 家目录注册靠解析跳过自动失效、不清理生产 store"
 *（§7.1 规则 3），但 governance.exportMemory 与 CC gate-preview 镜像曾把
 * Registry 全部条目原样作为 export 禁写根——生产 store 保留的 /Users/<user>
 * 条目会拒绝 home 下一切导出（~/Desktop/notes.md 等无处可落）。
 *
 * 修复后：构建禁写根列表时以 forbiddenWorkspaceRootReason（doctor 同款
 * 谓词、registry.env 同源探测）跳过禁止根条目；真实 workspace 根与中央
 * 存储根照旧禁写（隔离断言不放宽）。
 *
 * 沙箱铁律：mkdtemp 沙箱＋HOME=<fake home> 窗口注入（os.homedir 尊重
 * $HOME），绝不触真实 ~/.pi/agent、~/.claude 与任何真实记忆路径。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MasterStore } from "../../src/core/services/master-store.js";
import { WorkspaceStore } from "../../src/core/services/workspace-store.js";
import { GovernanceService } from "../../src/core/services/governance.js";
import { ProposalStore } from "../../src/storage/markdown/proposal-store.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { createFsResolverEnv } from "../../src/storage/registry/resolver-env.js";
import { WorkspaceMemoryRuntime } from "../../src/adapters/shared/runtime.js";
import { previewHighRiskAction } from "../../src/adapters/claude-code/gate-preview.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import { FakeConfirmation, FakeHostContext } from "./fake-host-adapter.js";

/** 在 process.env.HOME 指向 fake home 的窗口内执行异步 fn。 */
async function withHomeAsync<T>(fakeHome: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
}

interface StaleHomeFixture {
  readonly root: string;
  readonly storageRoot: string;
  readonly fakeHome: string;
  readonly projectDir: string;
  readonly registry: RegistryStore;
  cleanup(): void;
}

/**
 * 复刻生产事故现场：Registry 同时含（a）stale 家目录条目——由 homedir
 * 指向别处的 legacy env 注册（当时禁止根规则未上线），（b）真实项目
 * workspace 条目。之后所有探测以 HOME=fakeHome 运行。
 */
function makeStaleHomeFixture(): StaleHomeFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-export-deny-"));
  const storageRoot = path.join(root, "storage");
  const fakeHome = path.join(root, "fake-home");
  const projectDir = path.join(fakeHome, "Desktop", "website");
  fs.mkdirSync(projectDir, { recursive: true });
  const legacy = new RegistryStore(storageRoot, {
    env: { ...createFsResolverEnv(), homedir: () => path.join(root, "elsewhere") },
  });
  resolveWorkspaceOrThrow(legacy, fakeHome); // stale 家目录条目
  const registry = new RegistryStore(storageRoot); // 生产同款 env（尊重 $HOME）
  return {
    root,
    storageRoot,
    fakeHome,
    projectDir,
    registry,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

describe("governance.exportMemory：stale 禁止根条目不进 export 禁写根", () => {
  it("home 下导出放行；真实 workspace 根与中央根照旧拒绝", async () => {
    const f = makeStaleHomeFixture();
    try {
      await withHomeAsync(f.fakeHome, async () => {
        const project = resolveWorkspaceOrThrow(f.registry, f.projectDir);
        const host = new FakeHostContext({ cwd: f.projectDir, mode: "tui" });
        const governance = new GovernanceService({
          storageRoot: f.storageRoot,
          host,
          confirmation: new FakeConfirmation(host, ["approve", "approve", "approve"]),
          masterStore: new MasterStore(f.storageRoot),
          workspaceStore: new WorkspaceStore(f.storageRoot),
          proposalStore: new ProposalStore(f.storageRoot),
          registryStore: f.registry,
        });

        // 修复主张：stale /home 条目不再挡 home 下的任何导出落点。
        const target = path.join(f.fakeHome, "Desktop", "notes.md");
        const exported = await governance.exportMemory({
          targetPath: target,
          content: "# exported memory\n",
          reason: "user asked for an export",
        });
        assert.equal(exported.ok, true, exported.error ?? "");
        assert.equal(exported.outcome, "written");
        assert.equal(fs.readFileSync(target, "utf-8"), "# exported memory\n");

        // 隔离不放宽：真实注册的业务项目目录仍禁写。
        const deniedProject = await governance.exportMemory({
          targetPath: path.join(f.projectDir, "leak.md"),
          content: "x",
          reason: "r",
        });
        assert.equal(deniedProject.ok, false);
        assert.match(deniedProject.error ?? "", /export target refused/);
        assert.ok(
          (deniedProject.error ?? "").includes(project.workspaceId),
          "拒绝原因应指认真实 workspace 条目",
        );

        // 中央存储根仍禁写。
        const deniedStorage = await governance.exportMemory({
          targetPath: path.join(f.storageRoot, "leak.md"),
          content: "x",
          reason: "r",
        });
        assert.equal(deniedStorage.ok, false);
        assert.match(deniedStorage.error ?? "", /central storage root/);

        // 修复靠"构建时跳过"，不靠清理：stale 条目仍留存于 Registry。
        const doc = f.registry.load();
        const stalePaths = Object.values(doc.workspaces).map((w) => w.canonicalPath);
        assert.ok(stalePaths.some((p) => p === f.registry.env.canonicalize(f.fakeHome)));
      });
    } finally {
      f.cleanup();
    }
  });
});

describe("CC gate-preview previewExport：与 governance 同源过滤 stale 禁止根", () => {
  it("home 下导出 → ask（不再提前 deny）；真实 workspace 根 → deny", async () => {
    const f = makeStaleHomeFixture();
    try {
      await withHomeAsync(f.fakeHome, async () => {
        new MasterStore(f.storageRoot).ensureMaster();
        const host = new FakeHostContext({ cwd: f.projectDir, mode: "tui", sessionId: "gate" });
        const runtime = WorkspaceMemoryRuntime.create({
          storageRoot: f.storageRoot,
          cwd: f.projectDir,
          host,
          confirmation: new FakeConfirmation(host),
        });
        assert.equal(runtime.noWorkspace, null);
        assert.ok(runtime.workspaceId, "项目目录应正常解析 workspace");

        const allowed = previewHighRiskAction(
          runtime,
          {
            action: "export",
            targetPath: path.join(f.fakeHome, "Desktop", "notes.md"),
            reason: "user asked for an export",
          },
          "",
        );
        assert.equal(allowed.kind, "ask", JSON.stringify(allowed));
        assert.ok(allowed.kind === "ask" && allowed.title.startsWith("export memory to "));

        const denied = previewHighRiskAction(
          runtime,
          { action: "export", targetPath: path.join(f.projectDir, "leak.md"), reason: "r" },
          "",
        );
        assert.equal(denied.kind, "deny");
        assert.ok(denied.kind === "deny" && /export target refused/.test(denied.reason));
      });
    } finally {
      f.cleanup();
    }
  });
});
