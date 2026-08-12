/**
 * statusline 集成测试（CC-2 Exit Gate：输出格式断言）。
 *
 * - stdin＝statusline 专属 schema（workspace.current_dir／model.display_name）；
 * - 输出与 Pi footer 逐字同格式（`Agent: <name> · memory <layers> ·
 *   rev <n> · <health>`），agentName 来自注册投影；
 * - read-only：空存储上运行后零文件产生（绝不写状态）；
 * - 任何输入（含空 stdin）都输出格式合法的一行。
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { MasterStore } from "../../src/core/services/master-store.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { readWorkspaceMeta } from "../../src/storage/registry/identity-projection.js";
import {
  HOOK_SESSION_START,
  STATUSLINE_BIN,
  assertDistBuilt,
  makeSandbox,
  runCcBinary,
  sandboxEnv,
} from "./cc-harness.js";

const FOOTER_RE = /^Agent: (.+) · memory (.+) · rev (\d+) · (healthy|degraded|error)$/;

describe("CC statusline (dist binary)", () => {
  before(() => assertDistBuilt());

  it("renders the Pi footer format verbatim for a registered healthy workspace", () => {
    const sandbox = makeSandbox("sl-main");
    const env = sandboxEnv(sandbox.storageRoot);
    const master = new MasterStore(sandbox.storageRoot);
    master.ensureMaster();
    const start = runCcBinary(
      HOOK_SESSION_START,
      { session_id: "cc2-sl-1", cwd: sandbox.workspace, hook_event_name: "SessionStart", source: "startup" },
      env,
    );
    assert.equal(start.status, 0, `stderr: ${start.stderr}`);

    const doc = new RegistryStore(sandbox.storageRoot).load();
    const workspaceId = Object.keys(doc.workspaces)[0]!;
    const meta = readWorkspaceMeta(registryLayout(sandbox.storageRoot), workspaceId);
    assert.ok(meta, "workspace meta projected");

    const run = runCcBinary(
      STATUSLINE_BIN,
      {
        session_id: "cc2-sl-1",
        workspace: { current_dir: sandbox.workspace, project_dir: sandbox.workspace },
        model: { id: "claude-test", display_name: "Claude" },
      },
      env,
    );
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    const line = run.stdout.trim();
    assert.match(line, FOOTER_RE);
    assert.equal(line, `Agent: ${meta.agentName} · memory master+workspace · rev 0 · healthy`);
  });

  it("renders a well-formed unavailable line on empty storage and writes nothing (read-only)", () => {
    const sandbox = makeSandbox("sl-empty");
    const run = runCcBinary(
      STATUSLINE_BIN,
      { workspace: { current_dir: sandbox.workspace }, model: { display_name: "Claude" } },
      sandboxEnv(sandbox.storageRoot),
    );
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    const line = run.stdout.trim();
    assert.match(line, FOOTER_RE);
    assert.equal(line, "Agent: unbound · memory unavailable · rev 0 · degraded");
    // read-only 铁律：statusline 不产生任何文件（不注册、不建目录）。
    assert.deepEqual(fs.readdirSync(sandbox.storageRoot), [], "storage untouched by statusline");
  });

  it("tolerates empty stdin with a well-formed line", () => {
    const sandbox = makeSandbox("sl-nostdin");
    const run = runCcBinary(STATUSLINE_BIN, undefined, sandboxEnv(sandbox.storageRoot));
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.match(run.stdout.trim(), FOOTER_RE);
  });
});
