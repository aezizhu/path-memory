/**
 * UserPromptSubmit hook 集成测试（CC-2 Exit Gate：二回合零核心段／
 * master bump 刷新）。
 *
 * ADR-11 替代机制在跨进程下的行为：
 * - 回合 1（快照在、Master 未变、无检索命中）→ 零输出（append-only
 *   前缀保持 prompt-cache 稳定）；
 * - Master revision bump → 回合 2 发"取代此前核心段"的完整 core；
 * - 回合 3 恢复零输出（新快照已落盘）；
 * - 快照缺失（SessionStart 未跑过的会话）→ fail-safe 全量注入；
 * - lastUserPrompt 落盘（cwd-hash 文件，MCP 面 §6.8 启发式取用）。
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { MasterStore } from "../../src/core/services/master-store.js";
import { CORE_SUPERSEDE_NOTE } from "../../src/adapters/claude-code/hooks/user-prompt-submit.js";
import {
  loadLastUserPrompt,
  loadSessionSnapshot,
} from "../../src/adapters/claude-code/session-state.js";
import {
  HOOK_SESSION_START,
  HOOK_USER_PROMPT_SUBMIT,
  assertDistBuilt,
  hookSpecificOutput,
  makeSandbox,
  runCcBinary,
  sandboxEnv,
} from "./cc-harness.js";
import type { CcSandbox } from "./cc-harness.js";

const SESSION_ID = "cc2-ups-session-1";
// 与骨架内容零重叠的检索词：保证"无检索命中"分支确定性。
const PROMPT = "zebra quantum flamingo";

function promptInput(sandbox: CcSandbox, overrides: Record<string, unknown> = {}) {
  return {
    session_id: SESSION_ID,
    transcript_path: "/dev/null",
    cwd: sandbox.workspace,
    hook_event_name: "UserPromptSubmit",
    prompt: PROMPT,
    permission_mode: "default",
    ...overrides,
  };
}

describe("CC UserPromptSubmit hook (dist binary)", () => {
  before(() => assertDistBuilt());

  it("round 1 no core, master bump refreshes with supersede note, then byte-stable again", () => {
    const sandbox = makeSandbox("ups-rounds");
    const env = sandboxEnv(sandbox.storageRoot);
    const master = new MasterStore(sandbox.storageRoot);
    master.ensureMaster();
    assert.equal(
      master.write({ fileName: "MEMORY.md", content: "CC2-UPS-MARKER-ONE", baseRevision: 0, reason: "seed" }).ok,
      true,
    );

    const start = runCcBinary(
      HOOK_SESSION_START,
      { ...promptInput(sandbox), hook_event_name: "SessionStart", source: "startup" },
      env,
    );
    assert.equal(start.status, 0, `stderr: ${start.stderr}`);

    // 回合 1：快照在、Master rev 未变、无检索命中 → 零输出（零核心段）。
    const round1 = runCcBinary(HOOK_USER_PROMPT_SUBMIT, promptInput(sandbox), env);
    assert.equal(round1.status, 0, `stderr: ${round1.stderr}`);
    assert.equal(round1.stdout.trim(), "", `expected zero output, got: ${round1.stdout}`);

    // lastUserPrompt 已落盘（cwd-hash 文件）。
    const lastPrompt = loadLastUserPrompt(sandbox.storageRoot, sandbox.workspace);
    assert.ok(lastPrompt, "lastUserPrompt persisted");
    assert.equal(lastPrompt.prompt, PROMPT);
    assert.equal(lastPrompt.sessionId, SESSION_ID);

    // Master bump（rev 1 → 2）。
    assert.equal(
      master.write({ fileName: "MEMORY.md", content: "CC2-UPS-MARKER-TWO", baseRevision: 1, reason: "bump" }).ok,
      true,
    );

    // 回合 2：受控刷新——取代声明＋完整 core（含新 Master 内容）。
    const round2 = runCcBinary(HOOK_USER_PROMPT_SUBMIT, promptInput(sandbox), env);
    assert.equal(round2.status, 0, `stderr: ${round2.stderr}`);
    const output2 = hookSpecificOutput(round2);
    assert.ok(output2, `stdout not hook JSON: ${round2.stdout}`);
    assert.equal(output2.hookEventName, "UserPromptSubmit");
    const context2 = output2.additionalContext ?? "";
    assert.ok(context2.startsWith(CORE_SUPERSEDE_NOTE), "supersede note leads the refreshed core");
    assert.ok(context2.includes("# Workspace Memory Context"));
    assert.ok(context2.includes("CC2-UPS-MARKER-TWO"), "refreshed core carries the new master content");

    // 新快照落盘：controlled-refresh @ masterRevision 2。
    const saved = loadSessionSnapshot(sandbox.storageRoot, SESSION_ID);
    assert.ok(saved, "snapshot updated");
    assert.equal(saved.snapshot.masterRevision, 2);
    assert.equal(saved.snapshot.takenAt, "controlled-refresh");

    // 回合 3：核心前缀恢复字节稳定 → 再次零输出。
    const round3 = runCcBinary(HOOK_USER_PROMPT_SUBMIT, promptInput(sandbox), env);
    assert.equal(round3.status, 0, `stderr: ${round3.stderr}`);
    assert.equal(round3.stdout.trim(), "", `expected zero output, got: ${round3.stdout}`);
  });

  it("missing snapshot (session without SessionStart) fail-safes to a full core injection", () => {
    const sandbox = makeSandbox("ups-ghost");
    const env = sandboxEnv(sandbox.storageRoot);
    const master = new MasterStore(sandbox.storageRoot);
    master.ensureMaster();
    // 先经一次 SessionStart 完成注册（换个 session id，不产生 ghost 的快照）。
    const start = runCcBinary(
      HOOK_SESSION_START,
      { ...promptInput(sandbox), session_id: "cc2-ups-other", hook_event_name: "SessionStart", source: "startup" },
      env,
    );
    assert.equal(start.status, 0, `stderr: ${start.stderr}`);

    const run = runCcBinary(
      HOOK_USER_PROMPT_SUBMIT,
      promptInput(sandbox, { session_id: "cc2-ups-ghost" }),
      env,
    );
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    const context = hookSpecificOutput(run)?.additionalContext ?? "";
    assert.ok(context.startsWith(CORE_SUPERSEDE_NOTE), "full core injected when snapshot missing");
    assert.ok(context.includes("# Workspace Memory Context"));
  });
});
