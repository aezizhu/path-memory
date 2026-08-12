/**
 * CcAgentExecutor 单测（CC-4）：
 * - parseStreamJsonLine fixtures：assistant→message＋usage＋stop、
 *   user tool_result→tool-result（经 tool_use id→name 表）、result→
 *   终局 message＋usage＋stop(subtype)、system/init 与非 JSON 行忽略；
 * - cc-tool-names：host-neutral allowlist → CC `--allowedTools`（未知名
 *   fail closed、恒追加 workspace-memory MCP 工具）＋守卫类别映射；
 * - defaultCcArgs＝计划 §cc-agent-executor 的固定 argv 形态；
 * - 子设置文件：handoff artifacts 目录内 0600、hooks＋mcpServers 绝对
 *   路径接线；env 缺线协议元数据 → spawn reject（spawn-error）；
 * - spawn 失败（可执行缺失）reject。
 *
 * 沙箱铁律：storageRoot 一律 mkdtemp；不触真实 ~/.pi、~/.claude。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CC_CHILD_SETTINGS_FILENAME,
  CcAgentExecutor,
  buildCcChildSettingsJson,
  createStreamJsonParseState,
  defaultCcArgs,
  findCcPluginRoot,
  parseStreamJsonLine,
} from "../../src/collaboration/cc-agent-executor.js";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
  HANDOFF_CHILD_INSTRUCTION,
} from "../../src/collaboration/handoff-protocol.js";
import type { AgentSpawnSpec } from "../../src/core/ports/agent-executor-port.js";
import {
  WORKSPACE_MEMORY_MCP_TOOL_NAME,
  ccToolCategory,
  toCcAllowedTools,
} from "../../src/adapters/claude-code/cc-tool-names.js";
import { memoryLayout } from "../../src/storage/markdown/memory-layout.js";
import { SOURCE_ROOT } from "./cc-harness.js";

const WS_B = "b7f0b1a2-1111-4222-8333-444455556666";

function makeSpec(overrides: Partial<AgentSpawnSpec> = {}): AgentSpawnSpec {
  return {
    cwd: os.tmpdir(),
    env: {
      [ENV_HANDOFF_ID]: "h-exec-unit",
      [ENV_HANDOFF_FILE]: "/tmp/none",
      [ENV_HANDOFF_DEPTH]: "0",
      [ENV_EXPECTED_WORKSPACE]: WS_B,
    },
    allowedTools: ["read", "grep", "find", "ls"],
    instruction: HANDOFF_CHILD_INSTRUCTION,
    timeoutMs: 30_000,
    ...overrides,
  };
}

describe("parseStreamJsonLine（stream-json → AgentExecutionEvent）", () => {
  it("assistant: text+usage+stop_reason 映射并登记 tool_use id→name", () => {
    const state = createStreamJsonParseState();
    const line = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "reading the file" },
          { type: "tool_use", id: "toolu_01", name: "Read", input: { file_path: "/x" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 11, output_tokens: 7 },
      },
      session_id: "s1",
    });
    const events = parseStreamJsonLine(line, state);
    assert.deepEqual(events, [
      { type: "message", text: "reading the file" },
      { type: "usage", inputTokens: 11, outputTokens: 7 },
      { type: "stop", reason: "tool_use" },
    ]);
    assert.equal(state.toolNames.get("toolu_01"), "Read");
  });

  it("user tool_result: 经 id→name 表还原工具名；未知 id → unknown", () => {
    const state = createStreamJsonParseState();
    state.toolNames.set("toolu_01", "Read");
    const known = parseStreamJsonLine(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "data", is_error: false }],
        },
      }),
      state,
    );
    assert.deepEqual(known, [{ type: "tool-result", toolName: "Read", isError: false }]);
    const unknown = parseStreamJsonLine(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_99", content: [], is_error: true }],
        },
      }),
      state,
    );
    assert.deepEqual(unknown, [{ type: "tool-result", toolName: "unknown", isError: true }]);
  });

  it("result: 终局 message＋权威 usage＋stop(subtype)", () => {
    const state = createStreamJsonParseState();
    const events = parseStreamJsonLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done.\n\n```json\n{}\n```",
        usage: { input_tokens: 100, output_tokens: 42 },
        total_cost_usd: 0.01,
      }),
      state,
    );
    assert.deepEqual(events, [
      { type: "message", text: "done.\n\n```json\n{}\n```" },
      { type: "usage", inputTokens: 100, outputTokens: 42 },
      { type: "stop", reason: "success" },
    ]);
  });

  it("system/init、未知类型、非 JSON、空 usage 一律忽略／降级", () => {
    const state = createStreamJsonParseState();
    assert.deepEqual(parseStreamJsonLine(JSON.stringify({ type: "system", subtype: "init" }), state), []);
    assert.deepEqual(parseStreamJsonLine(JSON.stringify({ type: "stream_event", event: {} }), state), []);
    assert.deepEqual(parseStreamJsonLine("not json at all", state), []);
    assert.deepEqual(parseStreamJsonLine("42", state), []);
    // assistant 但缺 usage／stop_reason：只出 message。
    assert.deepEqual(
      parseStreamJsonLine(
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
        }),
        state,
      ),
      [{ type: "message", text: "hi" }],
    );
  });
});

describe("cc-tool-names（allowlist 映射＋守卫类别）", () => {
  it("默认只读集 → Read/Grep/Glob＋workspace-memory MCP 工具（去重）", () => {
    assert.deepEqual(toCcAllowedTools(["read", "grep", "find", "ls"]), [
      "Read",
      "Grep",
      "Glob",
      WORKSPACE_MEMORY_MCP_TOOL_NAME,
    ]);
  });

  it("writeGrant 解锁集：edit 展开三个编辑工具；未知名 fail closed 跳过", () => {
    assert.deepEqual(toCcAllowedTools(["read", "write", "edit", "bash", "nonexistent-tool", "workspace_memory"]), [
      "Read",
      "Write",
      "Edit",
      "MultiEdit",
      "NotebookEdit",
      "Bash",
      WORKSPACE_MEMORY_MCP_TOOL_NAME,
    ]);
  });

  it("守卫类别：read/write/bash/memory/other 全分支", () => {
    for (const name of ["Read", "Grep", "Glob"]) assert.equal(ccToolCategory(name), "read");
    for (const name of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
      assert.equal(ccToolCategory(name), "write");
    }
    assert.equal(ccToolCategory("Bash"), "bash");
    assert.equal(ccToolCategory("workspace_memory"), "memory");
    assert.equal(ccToolCategory(WORKSPACE_MEMORY_MCP_TOOL_NAME), "memory");
    assert.equal(ccToolCategory("WebFetch"), "other");
    assert.equal(ccToolCategory("Task"), "other");
  });
});

describe("defaultCcArgs（§cc-agent-executor 固定 argv 形态）", () => {
  it("argv＝-p stream-json verbose allowedTools settings instruction；正文不进 argv", () => {
    const spec = makeSpec();
    const args = defaultCcArgs(spec, "/tmp/settings.json");
    assert.deepEqual(args, [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--allowedTools",
      `Read,Grep,Glob,${WORKSPACE_MEMORY_MCP_TOOL_NAME}`,
      "--settings",
      "/tmp/settings.json",
      HANDOFF_CHILD_INSTRUCTION,
    ]);
  });
});

describe("子设置文件与 spawn 失败路径", () => {
  it("findCcPluginRoot 从 src 布局收敛到仓库根", () => {
    assert.equal(findCcPluginRoot(path.join(SOURCE_ROOT, "src", "collaboration")), SOURCE_ROOT);
  });

  it("buildCcChildSettingsJson：hooks＋mcpServers 绝对路径接线 dist 产物", () => {
    const parsed = JSON.parse(buildCcChildSettingsJson(SOURCE_ROOT)) as {
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }>>;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const distCc = path.join(SOURCE_ROOT, "dist", "src", "adapters", "claude-code");
    for (const [event, script, timeout] of [
      ["SessionStart", "session-start.js", 60],
      ["UserPromptSubmit", "user-prompt-submit.js", 30],
      ["PreToolUse", "pre-tool-use.js", 30],
      ["SessionEnd", "session-end.js", 30],
    ] as const) {
      const entry = parsed.hooks[event]?.[0]?.hooks[0];
      assert.ok(entry, `hooks.${event} wired`);
      assert.equal(entry.type, "command");
      assert.equal(entry.timeout, timeout);
      const scriptPath = path.join(distCc, "hooks", script);
      assert.ok(entry.command.includes(`"${scriptPath}"`), `absolute path for ${event}`);
      assert.ok(fs.existsSync(scriptPath), `dist artifact exists for ${event}（test:cc builds first）`);
    }
    const server = parsed.mcpServers["workspace-memory"];
    assert.ok(server, "workspace-memory MCP wired");
    assert.equal(server.command, "node");
    assert.deepEqual(server.args, [path.join(distCc, "mcp-server.js")]);
    assert.ok(fs.existsSync(server.args[0]!), "dist mcp-server exists");
  });

  it("spawn：子设置文件落 artifacts 目录、0600、内容为注入的 settings 正文", async () => {
    const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "path-memory-ccexec-"));
    const executor = new CcAgentExecutor({
      storageRoot,
      command: process.execPath,
      buildArgs: () => ["-e", "process.exit(0)"],
      buildSettings: () => '{"hooks":{},"mcpServers":{}}\n',
    });
    const spec = makeSpec();
    const handle = await executor.spawn(spec);
    for await (const event of handle.events) void event; // 等 exit
    const settingsFile = path.join(
      memoryLayout(storageRoot).workspaceHandoffArtifactsDir(WS_B),
      "h-exec-unit",
      CC_CHILD_SETTINGS_FILENAME,
    );
    assert.ok(fs.existsSync(settingsFile), "settings file in handoff artifacts dir");
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600, "settings file is 0600");
    assert.equal(fs.readFileSync(settingsFile, "utf-8"), '{"hooks":{},"mcpServers":{}}\n');
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });

  it("env 缺线协议元数据 → reject（failed(spawn-error) 的载体）", async () => {
    const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "path-memory-ccexec-"));
    const executor = new CcAgentExecutor({
      storageRoot,
      command: process.execPath,
      buildArgs: () => ["-e", "process.exit(0)"],
      buildSettings: () => "{}\n",
    });
    await assert.rejects(
      executor.spawn(makeSpec({ env: {} })),
      /线协议元数据/,
      "missing PI_WSM_* metadata must reject before spawning",
    );
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });

  it("可执行缺失 → reject（spawn-error）", async () => {
    const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "path-memory-ccexec-"));
    const executor = new CcAgentExecutor({
      storageRoot,
      command: path.join(storageRoot, "no-such-binary"),
      buildSettings: () => "{}\n",
    });
    await assert.rejects(executor.spawn(makeSpec()), /ENOENT/);
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });
});
