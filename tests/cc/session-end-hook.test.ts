/**
 * SessionEnd hook 集成测试（CC-2 Exit Gate：dispose 有界＋清理断言）。
 *
 * - 本会话 core 快照删除；lastUserPrompt 仅当仍归属本会话才删；
 * - 并发同 cwd 的他会话 prompt 文件不误删；
 * - TTL 清扫删除超龄会话文件；
 * - 空存储／缺目录下恒 exit 0（dispose 绝不阻断 CC 退出）。
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  CC_SESSION_STATE_TTL_MS,
  lastPromptPath,
  saveLastUserPrompt,
  sessionSnapshotPath,
} from "../../src/adapters/claude-code/session-state.js";
import {
  HOOK_SESSION_END,
  HOOK_SESSION_START,
  HOOK_USER_PROMPT_SUBMIT,
  assertDistBuilt,
  makeSandbox,
  runCcBinary,
  sandboxEnv,
} from "./cc-harness.js";

const SESSION_ID = "cc2-se-session-1";

describe("CC SessionEnd hook (dist binary)", () => {
  before(() => assertDistBuilt());

  it("removes this session's snapshot and its own lastUserPrompt; sweeps expired files", () => {
    const sandbox = makeSandbox("se-main");
    const env = sandboxEnv(sandbox.storageRoot);
    const base = {
      session_id: SESSION_ID,
      transcript_path: "/dev/null",
      cwd: sandbox.workspace,
      permission_mode: "default",
    };

    const start = runCcBinary(HOOK_SESSION_START, { ...base, hook_event_name: "SessionStart", source: "startup" }, env);
    assert.equal(start.status, 0, `stderr: ${start.stderr}`);
    const prompt = runCcBinary(
      HOOK_USER_PROMPT_SUBMIT,
      { ...base, hook_event_name: "UserPromptSubmit", prompt: "zebra quantum flamingo" },
      env,
    );
    assert.equal(prompt.status, 0, `stderr: ${prompt.stderr}`);

    const snapshotFile = sessionSnapshotPath(sandbox.storageRoot, SESSION_ID);
    const promptFile = lastPromptPath(sandbox.storageRoot, sandbox.workspace);
    assert.ok(fs.existsSync(snapshotFile), "snapshot exists before SessionEnd");
    assert.ok(fs.existsSync(promptFile), "prompt file exists before SessionEnd");

    // 超龄文件（mtime 拨回 TTL＋1 天）应被清扫。
    const staleFile = sessionSnapshotPath(sandbox.storageRoot, "cc2-se-stale");
    fs.writeFileSync(staleFile, "{}", { mode: 0o600 });
    const staleEpoch = (Date.now() - CC_SESSION_STATE_TTL_MS - 24 * 3_600_000) / 1000;
    fs.utimesSync(staleFile, staleEpoch, staleEpoch);

    const end = runCcBinary(HOOK_SESSION_END, { ...base, hook_event_name: "SessionEnd", reason: "exit" }, env);
    assert.equal(end.status, 0, `stderr: ${end.stderr}`);
    assert.equal(end.stdout.trim(), "", "SessionEnd emits nothing");
    assert.ok(!fs.existsSync(snapshotFile), "snapshot removed");
    assert.ok(!fs.existsSync(promptFile), "own lastUserPrompt removed");
    assert.ok(!fs.existsSync(staleFile), "expired file swept");
  });

  it("does not delete another session's lastUserPrompt for the same cwd", () => {
    const sandbox = makeSandbox("se-shared-cwd");
    const env = sandboxEnv(sandbox.storageRoot);
    // 他会话在同 cwd 留下的转递文件。
    saveLastUserPrompt(sandbox.storageRoot, sandbox.workspace, "cc2-se-other-session", "keep me");
    const promptFile = lastPromptPath(sandbox.storageRoot, sandbox.workspace);
    assert.ok(fs.existsSync(promptFile));

    const end = runCcBinary(
      HOOK_SESSION_END,
      { session_id: SESSION_ID, cwd: sandbox.workspace, hook_event_name: "SessionEnd", reason: "exit" },
      env,
    );
    assert.equal(end.status, 0, `stderr: ${end.stderr}`);
    assert.ok(fs.existsSync(promptFile), "other session's prompt file survives");
  });

  it("exits 0 on empty storage (nothing to dispose)", () => {
    const sandbox = makeSandbox("se-empty");
    const end = runCcBinary(
      HOOK_SESSION_END,
      { session_id: "cc2-se-none", cwd: sandbox.workspace, hook_event_name: "SessionEnd", reason: "exit" },
      sandboxEnv(sandbox.storageRoot),
    );
    assert.equal(end.status, 0, `stderr: ${end.stderr}`);
  });
});
