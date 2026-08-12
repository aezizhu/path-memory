/**
 * CC adapter 进程内单测（CC-2）：
 * - toCcHostMode 矩阵（handoff 优先／交互白名单／未知 fail closed）；
 * - resolveCcStorageRoot＝shared resolver 四分支委托（CC-5）；
 * - footer 模板与 Pi 逐字同格式（对 pi-ports.ts 源文本交叉核对，
 *   不 import Pi adapter——架构守卫禁止 cc→pi 反向依赖）；
 * - session-state：快照/lastUserPrompt 往返、损坏容错、文件名安全化、
 *   TTL 清扫上限；
 * - 插件 bundle 一致性：plugin.json 引用存在、hooks.json 四 hook 指向
 *   真实构建产物、11 个命令模板齐全。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toCcHostMode, renderFooterLine } from "../../src/adapters/claude-code/cc-ports.js";
import { isDirectEntry } from "../../src/adapters/claude-code/cc-hook-io.js";
import { resolveCcStorageRoot } from "../../src/adapters/claude-code/cc-runtime.js";
import { defaultStorageRoot } from "../../src/core/policy/config-guard.js";
import {
  ccSessionsDir,
  loadLastUserPrompt,
  loadSessionSnapshot,
  saveLastUserPrompt,
  saveSessionSnapshot,
  sessionSnapshotPath,
  sweepExpiredSessionState,
} from "../../src/adapters/claude-code/session-state.js";
import type { CoreContextSnapshot } from "../../src/core/domain/memory-types.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import { MEMORY_COMMANDS } from "../../src/adapters/pi/commands.js";
import { SOURCE_ROOT } from "./cc-harness.js";

function tmpRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `path-memory-ccunit-${label}-`));
}

const SNAPSHOT: CoreContextSnapshot = {
  workspaceId: "11111111-1111-4111-8111-111111111111" as WorkspaceId,
  corePrefixText: "# Workspace Memory Context\ncore-bytes",
  masterRevision: 3,
  workspaceRevision: 7,
  takenAt: "session-start",
};

describe("entry modules are side-effect free on import (sandbox iron rule)", () => {
  it("importing every entry module executes nothing", async () => {
    // 回归背景：hook 模块曾在 import 时直接跑 main()——测试进程以未
    // 消毒的 process.env 连上了真实中央存储（CC-2 实测事故）。守卫后：
    // - mcp-server 桩若在 import 时执行会 process.exit(1) 杀死本进程，
    //   本测试存活即证据；
    // - 其余入口若执行会读 stdin/构建 runtime/写会话文件。
    await import("../../src/adapters/claude-code/mcp-server.js");
    await import("../../src/adapters/claude-code/statusline.js");
    await import("../../src/adapters/claude-code/hooks/session-start.js");
    await import("../../src/adapters/claude-code/hooks/user-prompt-submit.js");
    await import("../../src/adapters/claude-code/hooks/session-end.js");
    await import("../../src/adapters/claude-code/hooks/pre-tool-use.js");
    assert.ok(true, "still alive: no entry module executed on import");
  });

  it("isDirectEntry matches only the actual process entry script", () => {
    const self = fileURLToPath(import.meta.url);
    assert.equal(isDirectEntry(import.meta.url, self), true, "own path matches");
    assert.equal(isDirectEntry(import.meta.url, "/usr/bin/other-entry.js"), false);
    // 显式 undefined 会落回默认参（process.argv[1]），用空串表达"无入口"。
    assert.equal(isDirectEntry(import.meta.url, ""), false, "empty argv[1] = not an entry");
  });
});

describe("toCcHostMode matrix", () => {
  it("handoff env wins over everything", () => {
    assert.equal(
      toCcHostMode({
        PI_WSM_HANDOFF_ID: "h1",
        PI_WSM_EXPECTED_WORKSPACE: "w1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
      }),
      "handoff-child",
    );
  });

  it("proven interactive entrypoints map to tui", () => {
    assert.equal(toCcHostMode({ CLAUDE_CODE_ENTRYPOINT: "cli" }), "tui");
    assert.equal(toCcHostMode({ CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }), "tui");
  });

  it("headless and unknown entrypoints fail closed to print", () => {
    for (const entrypoint of ["sdk-cli", "sdk-ts", "sdk-py", "something-new", ""]) {
      assert.equal(toCcHostMode({ CLAUDE_CODE_ENTRYPOINT: entrypoint }), "print", entrypoint);
    }
    assert.equal(toCcHostMode({}), "print", "missing entrypoint");
  });
});

describe("resolveCcStorageRoot delegates to the shared four-branch resolver (CC-5)", () => {
  // 分支 3/4 的 home 探测一律注入假 home（沙箱铁律：绝不探真实 ~/.pi）。
  const fakeHome = (root: string) => ({ homedir: () => root });

  it("PATH_MEMORY_ROOT wins over PI_CODING_AGENT_DIR", () => {
    const decision = resolveCcStorageRoot({
      PATH_MEMORY_ROOT: "/tmp/explicit-root",
      PI_CODING_AGENT_DIR: "/tmp/agent-dir",
    });
    assert.equal(decision.source, "PATH_MEMORY_ROOT");
    assert.equal(decision.storageRoot, path.resolve("/tmp/explicit-root"));
  });

  it("PI_CODING_AGENT_DIR appends workspace-memory", () => {
    const decision = resolveCcStorageRoot({ PI_CODING_AGENT_DIR: "/tmp/agent-dir" });
    assert.equal(decision.source, "PI_CODING_AGENT_DIR");
    assert.equal(decision.storageRoot, path.resolve("/tmp/agent-dir/workspace-memory"));
  });

  it("an existing Pi store is reused verbatim (zero-migration cross-host sharing)", () => {
    const home = tmpRoot("cchome-pi");
    const piStore = path.join(home, ".pi", "agent", "workspace-memory");
    fs.mkdirSync(path.join(piStore, "registry"), { recursive: true });
    fs.writeFileSync(path.join(piStore, "registry", "workspaces.json"), "{}");
    const decision = resolveCcStorageRoot({}, fakeHome(home));
    assert.equal(decision.source, "existing-pi-store");
    assert.equal(decision.storageRoot, piStore);
    // 生产默认根（~/.pi/agent/workspace-memory）与分支 3 候选同路径，
    // 但决策依据是 registry 存在性而非硬编码默认。
    assert.notEqual(decision.storageRoot, defaultStorageRoot(), "fake home, not the real one");
  });

  it("a fresh machine falls back to the neutral ~/.path-memory default", () => {
    const home = tmpRoot("cchome-fresh");
    const decision = resolveCcStorageRoot({}, fakeHome(home));
    assert.equal(decision.source, "path-memory-default");
    assert.equal(decision.storageRoot, path.join(home, ".path-memory"));
  });

  it("blank values are ignored (not treated as overrides)", () => {
    const home = tmpRoot("cchome-blank");
    const decision = resolveCcStorageRoot(
      { PATH_MEMORY_ROOT: "  ", PI_CODING_AGENT_DIR: "" },
      fakeHome(home),
    );
    assert.equal(decision.source, "path-memory-default");
  });
});

describe("footer format is verbatim-identical to the Pi host", () => {
  it("renderFooterLine matches the template literal in pi-ports.ts", () => {
    // 不 import Pi adapter（守卫禁止 cc→pi 依赖）：直接核对源文本里的
    // 模板字面量，任何一侧改动格式都会撕裂本断言。
    const piPorts = fs.readFileSync(
      path.join(SOURCE_ROOT, "src", "adapters", "pi", "pi-ports.ts"),
      "utf-8",
    );
    const template =
      "`Agent: ${snapshot.agentName} · memory ${snapshot.layers} · rev ${snapshot.revision} · ${snapshot.health}`";
    assert.ok(piPorts.includes(template), "Pi footer template literal present in pi-ports.ts");
    assert.equal(
      renderFooterLine({ agentName: "proj-x", layers: "master+workspace", revision: 12, health: "healthy" }),
      "Agent: proj-x · memory master+workspace · rev 12 · healthy",
    );
  });
});

describe("session-state files", () => {
  it("snapshot round-trips with 0600 and tolerates corruption", () => {
    const root = tmpRoot("snapshot");
    saveSessionSnapshot(root, "sess-1", "/tmp/ws", SNAPSHOT);
    const file = sessionSnapshotPath(root, "sess-1");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const loaded = loadSessionSnapshot(root, "sess-1");
    assert.ok(loaded);
    assert.deepEqual(loaded.snapshot, SNAPSHOT);
    // 损坏 → null（fail-safe：下一 turn 全量重注入）。
    fs.writeFileSync(file, "{corrupt", { mode: 0o600 });
    assert.equal(loadSessionSnapshot(root, "sess-1"), null);
    // shape 失配（缺 snapshot 字段）→ null。
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, sessionId: "sess-1" }), { mode: 0o600 });
    assert.equal(loadSessionSnapshot(root, "sess-1"), null);
  });

  it("hostile session ids cannot escape the cc-sessions dir", () => {
    const root = tmpRoot("hostile");
    const dir = ccSessionsDir(root);
    for (const hostile of ["../../evil", "..", "a/b", "x".repeat(200)]) {
      const file = sessionSnapshotPath(root, hostile);
      const resolved = path.resolve(file);
      assert.ok(
        resolved.startsWith(`${path.resolve(dir)}${path.sep}`),
        `escaped: ${hostile} -> ${resolved}`,
      );
    }
  });

  it("lastUserPrompt round-trips per cwd", () => {
    const root = tmpRoot("prompt");
    saveLastUserPrompt(root, "/tmp/ws-a", "sess-9", "remember the zebra");
    const loaded = loadLastUserPrompt(root, "/tmp/ws-a");
    assert.ok(loaded);
    assert.equal(loaded.prompt, "remember the zebra");
    assert.equal(loaded.sessionId, "sess-9");
    assert.equal(loadLastUserPrompt(root, "/tmp/ws-other"), null, "different cwd = different file");
  });

  it("sweep respects TTL and the bounded delete cap", () => {
    const root = tmpRoot("sweep");
    const old = (Date.now() - 100 * 24 * 3_600_000) / 1000;
    for (let i = 0; i < 5; i += 1) {
      saveSessionSnapshot(root, `stale-${i}`, "/tmp/ws", SNAPSHOT);
      const file = sessionSnapshotPath(root, `stale-${i}`);
      fs.utimesSync(file, old, old);
    }
    saveSessionSnapshot(root, "fresh", "/tmp/ws", SNAPSHOT);
    // 上限 2：单次只删 2 个（有界承诺）。
    assert.equal(sweepExpiredSessionState(root, { maxDeletes: 2 }), 2);
    // 余下 3 个超龄文件下次清扫收尾；fresh 恒存活。
    assert.equal(sweepExpiredSessionState(root, { maxDeletes: 100 }), 3);
    assert.ok(fs.existsSync(sessionSnapshotPath(root, "fresh")));
    assert.equal(sweepExpiredSessionState(root, { maxDeletes: 100 }), 0);
  });

  it("sweep on a missing dir is a no-op", () => {
    assert.equal(sweepExpiredSessionState(path.join(os.tmpdir(), "path-memory-ccunit-nonexistent")), 0);
  });
});

describe("plugin bundle consistency", () => {
  it("plugin.json references existing bundle files", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(SOURCE_ROOT, ".claude-plugin", "plugin.json"), "utf-8"),
    ) as { name: string; hooks: string; mcpServers: string; commands: string };
    assert.equal(manifest.name, "path-memory");
    for (const ref of [manifest.hooks, manifest.mcpServers, manifest.commands]) {
      assert.ok(fs.existsSync(path.join(SOURCE_ROOT, ref)), `missing plugin ref: ${ref}`);
    }
  });

  it("hooks.json wires all four hooks to real built entry points", () => {
    const hooksConfig = JSON.parse(
      fs.readFileSync(path.join(SOURCE_ROOT, "hooks", "hooks.json"), "utf-8"),
    ) as { hooks: Record<string, { hooks: { type: string; command: string }[] }[]> };
    const events = Object.keys(hooksConfig.hooks);
    assert.deepEqual(
      events.sort(),
      ["PreToolUse", "SessionEnd", "SessionStart", "UserPromptSubmit"],
      "exactly the four lifecycle hooks",
    );
    for (const [event, matchers] of Object.entries(hooksConfig.hooks)) {
      for (const matcher of matchers) {
        for (const hook of matcher.hooks) {
          assert.equal(hook.type, "command");
          const match = hook.command.match(/\$\{CLAUDE_PLUGIN_ROOT\}([^"]+)/);
          assert.ok(match, `${event}: command must use \${CLAUDE_PLUGIN_ROOT}: ${hook.command}`);
          const target = path.join(SOURCE_ROOT, match[1]!);
          assert.ok(fs.existsSync(target), `${event}: built entry missing: ${target}`);
        }
      }
    }
  });

  it(".mcp.json points the workspace-memory server at the (stub) mcp entry", () => {
    const mcp = JSON.parse(fs.readFileSync(path.join(SOURCE_ROOT, ".mcp.json"), "utf-8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const server = mcp.mcpServers["workspace-memory"];
    assert.ok(server, "workspace-memory server declared");
    assert.equal(server.command, "node");
    const arg = server.args[0]!;
    const rel = arg.replace("${CLAUDE_PLUGIN_ROOT}", "");
    assert.ok(fs.existsSync(path.join(SOURCE_ROOT, rel)), `mcp entry missing: ${rel}`);
  });

  it("ships all 11 memory command templates (same names as the Pi command face)", () => {
    for (const command of MEMORY_COMMANDS) {
      const file = path.join(SOURCE_ROOT, "commands", `${command}.md`);
      assert.ok(fs.existsSync(file), `missing command template: ${command}.md`);
      const body = fs.readFileSync(file, "utf-8");
      assert.ok(body.startsWith("---\n"), `${command}.md has frontmatter`);
      assert.ok(body.includes("workspace_memory"), `${command}.md drives the workspace_memory tool`);
    }
    const shipped = fs.readdirSync(path.join(SOURCE_ROOT, "commands")).filter((n) => n.endsWith(".md"));
    assert.equal(shipped.length, MEMORY_COMMANDS.length, "exactly 11 templates, no strays");
  });
});
