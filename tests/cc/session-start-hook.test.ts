/**
 * SessionStart hook 集成测试（CC-2 Exit Gate：注册＋overlay 输出断言）。
 *
 * 被测＝dist 二进制＋合成 stdin JSON＋PATH_MEMORY_ROOT=<tmp>：
 * - full 重建：workspace 注册进沙箱中央存储（canonicalPath＝ws 目录）；
 * - overlay 经 hookSpecificOutput.additionalContext 注入（核心前缀含
 *   Master 内容与 Memory Boundaries）；
 * - core 快照 0600 落盘且字节等于注入文本；
 * - 健康路径零 systemMessage；config 损坏 → degraded systemMessage 必达；
 * - handoff child 绑定失配 → 审计＋stderr 标记＋continue:false＋exit 2；
 *   绑定命中 → 任务包注入。
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MasterStore } from "../../src/core/services/master-store.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { readRecentAuditEvents } from "../../src/storage/registry/atomic-file.js";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
  WORKSPACE_MISMATCH_MARKER,
} from "../../src/collaboration/handoff-protocol.js";
import { sessionSnapshotPath } from "../../src/adapters/claude-code/session-state.js";
import {
  HOOK_SESSION_START,
  assertDistBuilt,
  hookSpecificOutput,
  makeSandbox,
  runCcBinary,
  sandboxEnv,
} from "./cc-harness.js";
import type { CcSandbox } from "./cc-harness.js";

const MASTER_MARKER = "CC2-SESSION-START-MASTER-MARKER";
const SESSION_ID = "cc2-ss-session-1";

function sessionStartInput(sandbox: CcSandbox, overrides: Record<string, unknown> = {}) {
  return {
    session_id: SESSION_ID,
    transcript_path: "/dev/null",
    cwd: sandbox.workspace,
    hook_event_name: "SessionStart",
    source: "startup",
    permission_mode: "default",
    ...overrides,
  };
}

describe("CC SessionStart hook (dist binary)", () => {
  before(() => assertDistBuilt());

  it("registers the workspace, injects core overlay, persists a 0600 snapshot", () => {
    const sandbox = makeSandbox("ss-main");
    const master = new MasterStore(sandbox.storageRoot);
    master.ensureMaster();
    const seeded = master.write({
      fileName: "MEMORY.md",
      content: MASTER_MARKER,
      baseRevision: 0,
      reason: "cc-2 test seed",
    });
    assert.equal(seeded.ok, true);
    assert.equal(seeded.revision, 1);

    const run = runCcBinary(HOOK_SESSION_START, sessionStartInput(sandbox), sandboxEnv(sandbox.storageRoot));
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);

    const output = hookSpecificOutput(run);
    assert.ok(output, `stdout not hook JSON: ${run.stdout}`);
    assert.equal(output.hookEventName, "SessionStart");
    const context = output.additionalContext ?? "";
    assert.ok(context.includes("# Workspace Memory Context"), "core header injected");
    assert.ok(context.includes(MASTER_MARKER), "master content injected");
    assert.ok(context.includes("## Memory Boundaries"), "boundaries section injected");
    // 健康路径：无 degraded systemMessage。
    assert.equal(run.json?.systemMessage, undefined, `unexpected systemMessage: ${String(run.json?.systemMessage)}`);

    // 注册进沙箱中央存储（canonicalPath＝ws 目录）。
    const doc = new RegistryStore(sandbox.storageRoot).load();
    const canonical = fs.realpathSync(sandbox.workspace);
    const entries = Object.values(doc.workspaces);
    assert.equal(entries.length, 1, "exactly one workspace registered");
    assert.equal(entries[0]!.canonicalPath, canonical);

    // 0600 快照落盘，字节＝注入文本（无 handoff 段时二者应一致）。
    const snapshotFile = sessionSnapshotPath(sandbox.storageRoot, SESSION_ID);
    assert.ok(fs.existsSync(snapshotFile), "session snapshot persisted");
    assert.equal(fs.statSync(snapshotFile).mode & 0o777, 0o600, "snapshot is 0600");
    const parsed = JSON.parse(fs.readFileSync(snapshotFile, "utf-8")) as {
      sessionId: string;
      cwd: string;
      snapshot: { corePrefixText: string; masterRevision: number; takenAt: string };
    };
    assert.equal(parsed.sessionId, SESSION_ID);
    assert.equal(parsed.cwd, sandbox.workspace);
    assert.equal(parsed.snapshot.masterRevision, 1);
    assert.equal(parsed.snapshot.takenAt, "session-start");
    assert.equal(parsed.snapshot.corePrefixText, context, "snapshot bytes == injected overlay");
  });

  it("surfaces degraded state via systemMessage (corrupt config.json)", () => {
    const sandbox = makeSandbox("ss-degraded");
    new MasterStore(sandbox.storageRoot).ensureMaster();
    fs.writeFileSync(path.join(sandbox.storageRoot, "config.json"), "{not json", { mode: 0o600 });

    const run = runCcBinary(HOOK_SESSION_START, sessionStartInput(sandbox), sandboxEnv(sandbox.storageRoot));
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    const systemMessage = String(run.json?.systemMessage ?? "");
    assert.ok(systemMessage.includes("degraded"), `expected degraded systemMessage, got: ${systemMessage}`);
    // degraded 仍照常注入（读取失败不折叠为空记忆，§6.6）。
    assert.ok((hookSpecificOutput(run)?.additionalContext ?? "").includes("# Workspace Memory Context"));
  });

  it("handoff child: binding mismatch fails closed (audit + marker + continue:false + exit 2)", () => {
    const sandbox = makeSandbox("ss-handoff-miss");
    new MasterStore(sandbox.storageRoot).ensureMaster();
    const env = sandboxEnv(sandbox.storageRoot, {
      [ENV_HANDOFF_ID]: "h-cc2-mismatch",
      [ENV_EXPECTED_WORKSPACE]: "00000000-dead-4bee-8f00-000000000001",
    });
    const run = runCcBinary(HOOK_SESSION_START, sessionStartInput(sandbox), env);
    assert.equal(run.status, 2, `expected blocking exit, stdout: ${run.stdout}`);
    assert.ok(run.stderr.includes(WORKSPACE_MISMATCH_MARKER), `stderr marker missing: ${run.stderr}`);
    assert.equal(run.json?.continue, false);
    const audits = readRecentAuditEvents(registryLayout(sandbox.storageRoot).auditDir, {
      event: "handoff-workspace-mismatch",
    });
    assert.equal(audits.length, 1, "mismatch audited");
    assert.equal(audits[0]!.handoffId, "h-cc2-mismatch");
  });

  it("handoff child: matching binding injects the task packet", () => {
    const sandbox = makeSandbox("ss-handoff-hit");
    new MasterStore(sandbox.storageRoot).ensureMaster();
    // 先普通启动一次完成注册，取真实 workspace UUID 作为 expected。
    const first = runCcBinary(HOOK_SESSION_START, sessionStartInput(sandbox), sandboxEnv(sandbox.storageRoot));
    assert.equal(first.status, 0, `stderr: ${first.stderr}`);
    const doc = new RegistryStore(sandbox.storageRoot).load();
    const workspaceId = Object.keys(doc.workspaces)[0]!;

    const taskFile = path.join(sandbox.root, "task-packet.md");
    fs.writeFileSync(taskFile, "CC2-TASK-PACKET-MARKER", { mode: 0o600 });
    const env = sandboxEnv(sandbox.storageRoot, {
      [ENV_HANDOFF_ID]: "h-cc2-match",
      [ENV_EXPECTED_WORKSPACE]: workspaceId,
      [ENV_HANDOFF_FILE]: taskFile,
    });
    const run = runCcBinary(HOOK_SESSION_START, sessionStartInput(sandbox), env);
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    const context = hookSpecificOutput(run)?.additionalContext ?? "";
    assert.ok(context.includes("# Handoff Task Context"), "task overlay injected");
    assert.ok(context.includes("CC2-TASK-PACKET-MARKER"), "task packet body injected");
  });
});
