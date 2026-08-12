/**
 * PreToolUse 高危门控集成测试（CC-3 Exit Gate：CC 版确认矩阵，
 * dist 二进制＋合成 stdin＋PATH_MEMORY_ROOT=<tmp>）。
 *
 * - 非 workspace_memory 工具／非高危动作／不入确认路径的分支 → 不表态；
 * - 全部高危动作 × 交互（tui）→ permissionDecision:"ask"＋Pi 确认体逐字
 *   reason＋0600 单次 gate token 落盘；
 * - 全部高危动作 × 非交互（print／handoff-child）→ "deny" 且不写 token；
 * - export 目标违反 path-guard → 提前 "deny"；
 * - handoff-child 的非 workspace_memory 工具：界内不表态（越界／失配
 *   路径见 pre-tool-use-child-guard.test.ts，CC-4）。
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MasterStore } from "../../src/core/services/master-store.js";
import { WorkspaceStore } from "../../src/core/services/workspace-store.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { BackupStore } from "../../src/storage/backups.js";
import { ProposalStore, newProposalId } from "../../src/storage/markdown/proposal-store.js";
import { nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { loadCollaborationConfig } from "../../src/collaboration/collab-config.js";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { makeEnvelope } from "../unit/handoff-fixtures.js";
import { createHandoff } from "../../src/collaboration/handoff-service.js";
import { ENV_EXPECTED_WORKSPACE, ENV_HANDOFF_ID } from "../../src/collaboration/handoff-protocol.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import { saveLastUserPrompt } from "../../src/adapters/claude-code/session-state.js";
import { gateTokenPath } from "../../src/adapters/claude-code/gate-token.js";
import {
  HOOK_PRE_TOOL_USE,
  HOOK_SESSION_START,
  assertDistBuilt,
  makeSandbox,
  runCcBinary,
  sandboxEnv,
} from "./cc-harness.js";
import type { CcSandbox, HookRun } from "./cc-harness.js";

const SESSION = "cc3-gate-session";
const MCP_TOOL = "mcp__workspace-memory__workspace_memory";
const EXPLICIT_PROMPT = "记住下面这些长期事实";

function preToolUseInput(
  cwd: string,
  toolInput: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    session_id: SESSION,
    transcript_path: "/dev/null",
    cwd,
    hook_event_name: "PreToolUse",
    permission_mode: "default",
    tool_name: MCP_TOOL,
    tool_input: toolInput,
    tool_use_id: "tu-1",
    ...overrides,
  };
}

function permissionOutput(
  run: HookRun,
): { permissionDecision?: string; permissionDecisionReason?: string } | null {
  const value = run.json?.hookSpecificOutput;
  return typeof value === "object" && value !== null
    ? (value as { permissionDecision?: string; permissionDecisionReason?: string })
    : null;
}

/** 已注册＋两层内容就绪的沙箱（session-start 注册，直写 store 播种）。 */
interface GateFixture {
  readonly sandbox: CcSandbox;
  readonly workspaceId: WorkspaceId;
  readonly peerWorkspaceId: WorkspaceId;
  readonly pendingProposalId: string;
  readonly backupId: string;
  readonly pendingHandoffId: string;
  readonly rebindTarget: string;
}

async function buildFixture(): Promise<GateFixture> {
  const sandbox = makeSandbox("gate");
  const storageRoot = sandbox.storageRoot;
  const master = new MasterStore(storageRoot);
  master.ensureMaster();
  const seeded = master.write({
    fileName: "MEMORY.md",
    content: "OLD-MASTER-LINE",
    baseRevision: 0,
    reason: "cc-3 gate seed",
  });
  assert.equal(seeded.ok, true);

  // 注册当前 workspace（生产同路径：SessionStart full runtime）。
  const start = runCcBinary(
    HOOK_SESSION_START,
    { session_id: SESSION, cwd: sandbox.workspace, hook_event_name: "SessionStart", source: "startup" },
    sandboxEnv(storageRoot),
  );
  assert.equal(start.status, 0, `session-start stderr: ${start.stderr}`);
  const doc = new RegistryStore(storageRoot).load();
  const workspaceId = Object.keys(doc.workspaces)[0]! as WorkspaceId;

  const workspaceStore = new WorkspaceStore(storageRoot);
  const meta = workspaceStore.ensureWorkspace(workspaceId, {
    agentName: "gate-ws",
    displayName: "gate-ws",
    publicRole: "",
    state: "active",
  });
  const wsSeed = workspaceStore.write({
    workspaceId,
    fileName: "MEMORY.md",
    content: "OLD-WS-LINE",
    baseRevision: meta.revision,
    reason: "cc-3 gate seed",
  });
  assert.equal(wsSeed.ok, true);

  // 第二个 workspace（accept 用的 handoff 来源）。
  const peerDir = path.join(sandbox.root, "ws-peer");
  fs.mkdirSync(peerDir, { recursive: true });
  const peerStart = runCcBinary(
    HOOK_SESSION_START,
    { session_id: `${SESSION}-peer`, cwd: peerDir, hook_event_name: "SessionStart", source: "startup" },
    sandboxEnv(storageRoot),
  );
  assert.equal(peerStart.status, 0, `peer session-start stderr: ${peerStart.stderr}`);
  const peerWorkspaceId = Object.keys(new RegistryStore(storageRoot).load().workspaces).find(
    (id) => id !== workspaceId,
  )! as WorkspaceId;

  // 待审 proposal（promote 门控用）。
  const proposalStore = new ProposalStore(storageRoot);
  const pendingProposalId = newProposalId(Date.now());
  const saved = proposalStore.save({
    schemaVersion: 1,
    proposalId: pendingProposalId,
    workspaceId,
    kind: "promote",
    title: "seeded promote proposal",
    change: {
      targetLayer: "master",
      targetFile: "MEMORY.md",
      baseRevision: 1,
      proposedContent: "PROMOTED-MASTER-CONTENT",
      diff: null,
    },
    reason: "cc-3 gate promote seed",
    source: "model",
    evidenceStatus: "unverified",
    confidence: 0.5,
    createdAt: nowSingaporeIso(),
    status: "pending",
    decidedAt: null,
    decidedBy: null,
  });
  assert.equal(saved.ok, true, saved.error ?? "proposal saved");

  // 可恢复备份（restore 门控用）。
  const backup = new BackupStore(storageRoot).create({
    layer: "master",
    workspaceId: null,
    fileName: "MEMORY.md",
    content: "BACKUP-MASTER-CONTENT",
    revision: 1,
    kind: "overwrite",
    reason: "cc-3 gate restore seed",
  });

  // pending handoff（accept 门控用：peer → 当前 workspace）。
  const config = loadCollaborationConfig(storageRoot);
  const store = new HandoffStore(storageRoot, { config });
  const creation = await createHandoff(
    {
      fromWorkspaceId: peerWorkspaceId,
      toWorkspaceId: workspaceId,
      task: "run the seeded gate task",
      context: "",
      references: [],
      successCriteria: ["done"],
      parentId: null,
      depth: 0,
    },
    { store, config, targetExists: () => true, boundary: null },
  );
  assert.equal(creation.ok, true, creation.ok ? "" : creation.rejection.message);
  const pendingHandoffId = creation.ok ? creation.envelope.handoffId : "";

  // rebind 目标目录（存在且未绑定其他 workspace）。
  const rebindTarget = path.join(sandbox.root, "ws-moved");
  fs.mkdirSync(rebindTarget, { recursive: true });

  return {
    sandbox,
    workspaceId,
    peerWorkspaceId,
    pendingProposalId,
    backupId: backup.backupId,
    pendingHandoffId,
    rebindTarget,
  };
}

describe("CC PreToolUse high-risk gate (dist binary)", () => {
  let fx: GateFixture;
  before(async () => {
    assertDistBuilt();
    fx = await buildFixture();
    assert.ok(fx.pendingHandoffId.length > 0, "pending handoff seeded");
  });

  function run(
    toolInput: Record<string, unknown>,
    envOverrides: Record<string, string | undefined> = {},
    inputOverrides: Record<string, unknown> = {},
  ): HookRun {
    return runCcBinary(
      HOOK_PRE_TOOL_USE,
      preToolUseInput(fx.sandbox.workspace, toolInput, inputOverrides),
      sandboxEnv(fx.sandbox.storageRoot, envOverrides),
    );
  }

  function seedPrompt(prompt: string): void {
    saveLastUserPrompt(fx.sandbox.storageRoot, fx.sandbox.workspace, SESSION, prompt);
  }

  /** 全部高危动作的门控输入（label → tool_input 工厂）。 */
  function gatedInputs(): Array<{ label: string; toolInput: Record<string, unknown>; marker: string }> {
    return [
      {
        label: "write-master",
        toolInput: {
          action: "write",
          layer: "master",
          file: "MEMORY.md",
          content: "NEW-MASTER-LINE",
          reason: "gate test",
        },
        marker: "write-master: master/MEMORY.md",
      },
      {
        label: "write-workspace-overwrite",
        toolInput: {
          action: "write",
          layer: "workspace",
          file: "MEMORY.md",
          content: "NEW-WS-CONTENT",
          mutation: "overwrite",
          reason: "gate test",
        },
        marker: `overwrite: workspace:${fx.workspaceId}/MEMORY.md`,
      },
      {
        label: "promote",
        toolInput: { action: "promote", proposalId: fx.pendingProposalId },
        marker: "promote: seeded promote proposal",
      },
      {
        label: "forget-workspace",
        toolInput: {
          action: "forget",
          layer: "workspace",
          file: "MEMORY.md",
          content: "WS-AFTER-FORGET",
          reason: "gate test",
        },
        marker: `forget-workspace: workspace:${fx.workspaceId}/MEMORY.md`,
      },
      {
        label: "forget-master",
        toolInput: {
          action: "forget",
          layer: "master",
          file: "MEMORY.md",
          content: "MASTER-AFTER-FORGET",
          reason: "gate test",
        },
        marker: "forget-master: forget(master): MEMORY.md",
      },
      {
        label: "restore",
        toolInput: { action: "restore", backupId: fx.backupId, reason: "gate test" },
        marker: `restore master/MEMORY.md from ${fx.backupId}`,
      },
      {
        label: "export",
        toolInput: {
          action: "export",
          targetPath: path.join(fx.sandbox.root, "export-out.md"),
          reason: "gate test",
        },
        marker: "export memory to ",
      },
      {
        label: "rebind",
        toolInput: { action: "rebind", newPath: fx.rebindTarget },
        marker: "重绑定到新路径",
      },
      {
        label: "accept",
        toolInput: { action: "accept", handoffId: fx.pendingHandoffId },
        marker: "执行 handoff：",
      },
    ];
  }

  it("non-target tools and non-candidate actions pass through with no decision", () => {
    seedPrompt(EXPLICIT_PROMPT);
    const bash = run({ command: "ls" }, {}, { tool_name: "Bash" });
    assert.equal(bash.status, 0);
    assert.equal(bash.stdout.trim(), "", "no decision for non-target tools");

    for (const toolInput of [
      { action: "status" },
      { action: "read", layer: "master", file: "MEMORY.md" },
      { action: "search", query: "zebra" },
      { action: "propose", layer: "master", file: "MEMORY.md", content: "x", reason: "r" },
      // 高危候选但不入确认路径的分支：
      { action: "promote" }, // 只读列表
      { action: "restore" }, // 只读列表
      { action: "write", layer: "workspace", file: "MEMORY.md", content: "x", reason: "r" }, // append=allow
      { action: "write", layer: "daily", content: "x", reason: "r" },
    ]) {
      const result = run(toolInput);
      assert.equal(result.status, 0, JSON.stringify(toolInput));
      assert.equal(result.stdout.trim(), "", `no decision for ${JSON.stringify(toolInput)}`);
    }
  });

  it("model-autonomous master write is proposal-only: not gated", () => {
    seedPrompt("please just proceed with the task");
    const result = run({
      action: "write",
      layer: "master",
      file: "MEMORY.md",
      content: "NEW-MASTER-LINE",
      reason: "gate test",
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "", "proposal-only path is not gated");
  });

  it("interactive: every high-risk action gets ask + verbatim confirmation body + 0600 token", () => {
    seedPrompt(EXPLICIT_PROMPT);
    for (const { label, toolInput, marker } of gatedInputs()) {
      const result = run(toolInput);
      assert.equal(result.status, 0, `${label} stderr: ${result.stderr}`);
      const output = permissionOutput(result);
      assert.ok(output, `${label}: stdout not hook JSON: ${result.stdout}`);
      assert.equal(output.permissionDecision, "ask", label);
      const reason = output.permissionDecisionReason ?? "";
      assert.ok(reason.startsWith("【待确认】"), `${label}: Pi confirmation body prefix`);
      assert.ok(reason.includes(marker), `${label}: reason missing marker '${marker}':\n${reason}`);

      const tokenFile = gateTokenPath(fx.sandbox.storageRoot, SESSION, toolInput);
      assert.ok(fs.existsSync(tokenFile), `${label}: gate token issued`);
      assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600, `${label}: token is 0600`);
      fs.rmSync(tokenFile, { force: true }); // 清场，避免跨用例串扰
    }
  });

  it("interactive: write-master ask body carries the governance-identical diff", () => {
    seedPrompt(EXPLICIT_PROMPT);
    const toolInput = {
      action: "write",
      layer: "master",
      file: "MEMORY.md",
      content: "NEW-MASTER-LINE",
      reason: "gate test",
    };
    const result = run(toolInput);
    const reason = permissionOutput(result)?.permissionDecisionReason ?? "";
    assert.ok(reason.includes("原因：gate test"), "detail 原因 line");
    assert.ok(reason.includes("变更形态：append"), "detail mutation line");
    assert.ok(reason.includes("── diff ──"), "diff section present");
    assert.ok(reason.includes("+ NEW-MASTER-LINE"), "diff shows the appended line");
    fs.rmSync(gateTokenPath(fx.sandbox.storageRoot, SESSION, toolInput), { force: true });
  });

  it("non-interactive (headless print): every high-risk action is denied without a token", () => {
    seedPrompt(EXPLICIT_PROMPT);
    for (const { label, toolInput } of gatedInputs()) {
      const result = run(toolInput, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
      assert.equal(result.status, 0, `${label} stderr: ${result.stderr}`);
      const output = permissionOutput(result);
      assert.ok(output, `${label}: stdout not hook JSON: ${result.stdout}`);
      assert.equal(output.permissionDecision, "deny", label);
      assert.ok(
        (output.permissionDecisionReason ?? "").includes("非交互模式"),
        `${label}: deny reason names the non-interactive mode`,
      );
      assert.equal(
        fs.existsSync(gateTokenPath(fx.sandbox.storageRoot, SESSION, toolInput)),
        false,
        `${label}: no token written on deny`,
      );
    }
  });

  it("handoff-child: high-risk workspace_memory actions are denied without a token", () => {
    seedPrompt(EXPLICIT_PROMPT);
    const toolInput = {
      action: "write",
      layer: "master",
      file: "MEMORY.md",
      content: "NEW-MASTER-LINE",
      reason: "gate test",
    };
    const result = run(toolInput, {
      [ENV_HANDOFF_ID]: "h-gate",
      [ENV_EXPECTED_WORKSPACE]: fx.workspaceId,
    });
    const output = permissionOutput(result);
    assert.equal(output?.permissionDecision, "deny");
    assert.ok((output?.permissionDecisionReason ?? "").includes("handoff-child"));
    assert.equal(fs.existsSync(gateTokenPath(fx.sandbox.storageRoot, SESSION, toolInput)), false);
  });

  it("handoff-child: in-bounds non-workspace_memory tools pass the boundary guard silently", () => {
    // CC-4 边界守卫已激活：界内命令（不触敏感根）不表态；越界拒绝与
    // 失配中止由 pre-tool-use-child-guard.test.ts 全量覆盖。需要真实
    // envelope——守卫默认拒绝一切未被本 handoff 授予的工具。
    const store = new HandoffStore(fx.sandbox.storageRoot);
    const granted = makeEnvelope({
      handoffId: "h-gate-bash",
      toWorkspaceId: fx.workspaceId,
      allowedTools: ["read", "grep", "find", "ls", "bash"],
    });
    if (store.tryRead(granted.handoffId) === null) store.create(granted);
    const result = run({ command: "cat /etc/hosts" }, {
      [ENV_HANDOFF_ID]: granted.handoffId,
      [ENV_EXPECTED_WORKSPACE]: fx.workspaceId,
    }, { tool_name: "Bash" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "", "in-bounds granted child tool call gets no decision");
  });

  it("export into a registered workspace root is denied up-front (path-guard verbatim)", () => {
    seedPrompt(EXPLICIT_PROMPT);
    const toolInput = {
      action: "export",
      targetPath: path.join(fx.sandbox.workspace, "leak.md"),
      reason: "gate test",
    };
    const result = run(toolInput);
    const output = permissionOutput(result);
    assert.equal(output?.permissionDecision, "deny");
    assert.ok(
      (output?.permissionDecisionReason ?? "").includes("workspace"),
      `deny reason cites the violated root: ${output?.permissionDecisionReason}`,
    );
    assert.equal(fs.existsSync(gateTokenPath(fx.sandbox.storageRoot, SESSION, toolInput)), false);
  });
});
