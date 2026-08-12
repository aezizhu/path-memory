/**
 * MCP stdio 集成测试（CC-3 Exit Gate）：dist server 进程 + 真 JSON-RPC。
 *
 * - initialize → tools/list：单工具 workspace_memory，schema＝17 动作
 *   扩展枚举（15＋rebind/accept），description 融合 Pi 三段；
 * - tools/call：status 成功；initialize＋write workspace append（explicit
 *   intent 经 lastUserPrompt 文件转递）成功落盘；
 * - 确认握手：write master 无 token → denied(non-interactive)；有 token →
 *   written（token 单次使用，二次同参调用回落 denied）；
 * - propose 全模式可用（交互 tui 与 headless print 两个 server 环境）；
 * - agents 照常可用（collab 装配不依赖 executor 桩的 spawn）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { MasterStore } from "../../src/core/services/master-store.js";
import { saveLastUserPrompt } from "../../src/adapters/claude-code/session-state.js";
import { ccGatesDir, issueGateToken } from "../../src/adapters/claude-code/gate-token.js";
import { WORKSPACE_MEMORY_TOOL_NAME } from "../../src/adapters/shared/memory-actions.js";
import { assertDistBuilt, makeSandbox, sandboxEnv } from "./cc-harness.js";
import type { CcSandbox } from "./cc-harness.js";
import { McpStdioClient, parseEnvelope } from "./mcp-harness.js";

const EXPLICIT_PROMPT = "记住这些内容到长期记忆";

interface ToolsListResult {
  tools: Array<{
    name: string;
    description?: string;
    inputSchema: {
      type: string;
      properties?: Record<string, { anyOf?: Array<{ const?: string }> }>;
      required?: string[];
    };
  }>;
}

describe("CC MCP server (dist binary, stdio JSON-RPC)", () => {
  let sandbox: CcSandbox;
  let client: McpStdioClient;

  before(async () => {
    assertDistBuilt();
    sandbox = makeSandbox("mcp");
    new MasterStore(sandbox.storageRoot).ensureMaster();
    client = new McpStdioClient(
      sandboxEnv(sandbox.storageRoot, { CLAUDE_PROJECT_DIR: sandbox.workspace }),
      sandbox.workspace,
    );
    await client.initialize();
  });

  after(async () =>
    // 挂起请求已各自超时；close 收尾进程。
    client.close());

  it("tools/list exposes the single 17-action tool with the fused description", async () => {
    const result = (await client.request("tools/list", {})) as ToolsListResult;
    assert.equal(result.tools.length, 1, "exactly one tool");
    const tool = result.tools[0]!;
    assert.equal(tool.name, WORKSPACE_MEMORY_TOOL_NAME);

    const actionSchema = tool.inputSchema.properties?.action;
    const literals = (actionSchema?.anyOf ?? []).map((entry) => entry.const);
    assert.equal(literals.length, 17, `17 actions (got: ${literals.join(",")})`);
    for (const expected of ["status", "write", "promote", "handoff", "inbox", "rebind", "accept"]) {
      assert.ok(literals.includes(expected), `action enum includes ${expected}`);
    }
    assert.deepEqual(tool.inputSchema.required, ["action"]);

    const description = tool.description ?? "";
    assert.ok(description.includes("分层工作区记忆"), "Pi description fused");
    assert.ok(description.includes("读写当前工作区的分层长期记忆"), "promptSnippet fused");
    assert.ok(description.includes("用户明确要求记住某事时"), "promptGuidelines fused");
    assert.ok(description.includes("rebind/accept"), "adapter-gated actions declared");
  });

  it("status succeeds and registers the workspace (full runtime per call)", async () => {
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "status" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const envelope = parseEnvelope(result);
    assert.equal(envelope.action, "status");
    assert.ok(typeof envelope.workspaceId === "string", "workspace bound");
  });

  it("initialize + explicit workspace append write lands (lastUserPrompt via cwd-hash file)", async () => {
    saveLastUserPrompt(sandbox.storageRoot, sandbox.workspace, null, EXPLICIT_PROMPT);
    const init = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "initialize" });
    assert.notEqual(init.isError, true, JSON.stringify(init));

    const write = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, {
      action: "write",
      layer: "workspace",
      file: "MEMORY.md",
      content: "CC3-MCP-APPEND-MARKER",
      reason: "mcp integration test",
    });
    assert.notEqual(write.isError, true, JSON.stringify(write));
    const envelope = parseEnvelope(write);
    assert.equal(envelope.outcome, "written");
    assert.equal(envelope.readBackVerified, true);

    const read = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, {
      action: "read",
      layer: "workspace",
      file: "MEMORY.md",
    });
    const readData = parseEnvelope(read).data as { content: string };
    assert.ok(readData.content.includes("CC3-MCP-APPEND-MARKER"), "write persisted");
  });

  it("master write without a gate token fails closed (denied non-interactive)", async () => {
    saveLastUserPrompt(sandbox.storageRoot, sandbox.workspace, null, EXPLICIT_PROMPT);
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, {
      action: "write",
      layer: "master",
      file: "MEMORY.md",
      content: "CC3-MASTER-NO-TOKEN",
      reason: "mcp integration test",
    });
    assert.equal(result.isError, true, "master write must not pass without a token");
    const envelope = parseEnvelope(result);
    assert.equal(envelope.outcome, "denied");
    assert.ok(
      String(envelope.error).includes("confirmation denied: non-interactive"),
      String(envelope.error),
    );
  });

  it("master write with a pre-issued gate token is approved; the token is single-use", async () => {
    saveLastUserPrompt(sandbox.storageRoot, sandbox.workspace, null, EXPLICIT_PROMPT);
    const args = {
      action: "write",
      layer: "master",
      file: "MEMORY.md",
      content: "CC3-MASTER-WITH-TOKEN",
      reason: "mcp integration test",
    };
    issueGateToken(sandbox.storageRoot, "cc3-mcp-session", args, "write-master");

    const approved = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, args);
    assert.notEqual(approved.isError, true, JSON.stringify(approved));
    const envelope = parseEnvelope(approved);
    assert.equal(envelope.outcome, "written");
    assert.equal(envelope.readBackVerified, true);

    // token 已被原子消费：目录内不再有可用 token，二次同参调用回落 denied。
    const leftovers = fs
      .readdirSync(ccGatesDir(sandbox.storageRoot))
      .filter((name) => name.endsWith(".json"));
    assert.deepEqual(leftovers, [], "token consumed (single-use)");
    const replay = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, args);
    assert.equal(replay.isError, true, "replay without a fresh token is denied");
    assert.equal(parseEnvelope(replay).outcome, "denied");
  });

  it("agents works without the CC-4 executor (collab wiring intact)", async () => {
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "agents" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(parseEnvelope(result).outcome, "listed");
  });

  it("schema violations come back as invalid-params envelopes (isError)", async () => {
    const result = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, { action: "no-such-action" });
    assert.equal(result.isError, true);
    const envelope = parseEnvelope(result);
    assert.equal(envelope.outcome, "invalid-params");
  });

  it("propose is available in every mode (interactive tui and headless print)", async () => {
    saveLastUserPrompt(sandbox.storageRoot, sandbox.workspace, null, "");
    const proposeArgs = {
      action: "propose",
      layer: "master",
      file: "MEMORY.md",
      content: "CC3-PROPOSED-FACT",
      reason: "mcp propose matrix",
    };

    const interactive = await client.callTool(WORKSPACE_MEMORY_TOOL_NAME, proposeArgs);
    assert.notEqual(interactive.isError, true, JSON.stringify(interactive));
    assert.equal(parseEnvelope(interactive).outcome, "proposal-created");

    // headless server（CLAUDE_CODE_ENTRYPOINT=sdk-cli → mode=print）。
    const headless = new McpStdioClient(
      sandboxEnv(sandbox.storageRoot, {
        CLAUDE_PROJECT_DIR: sandbox.workspace,
        CLAUDE_CODE_ENTRYPOINT: "sdk-cli",
      }),
      sandbox.workspace,
    );
    try {
      await headless.initialize();
      const result = await headless.callTool(WORKSPACE_MEMORY_TOOL_NAME, proposeArgs);
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.equal(parseEnvelope(result).outcome, "proposal-created");

      // 同一 headless 环境下高危写仍 fail closed（矩阵的非交互列）。
      saveLastUserPrompt(sandbox.storageRoot, sandbox.workspace, null, EXPLICIT_PROMPT);
      const master = await headless.callTool(WORKSPACE_MEMORY_TOOL_NAME, {
        action: "write",
        layer: "master",
        file: "MEMORY.md",
        content: "CC3-HEADLESS-MASTER",
        reason: "mcp propose matrix",
      });
      assert.equal(master.isError, true);
      assert.equal(parseEnvelope(master).outcome, "denied");
    } finally {
      await headless.close();
    }
  });
});
