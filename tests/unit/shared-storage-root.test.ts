/**
 * 共享中央存储根 resolver 单测（CC-5；CC adapter 计划 §共享中央存储）。
 *
 * 覆盖：
 * - 四分支优先级：PATH_MEMORY_ROOT → PI_CODING_AGENT_DIR →
 *   既有 Pi store（registry/workspaces.json 存在）→ ~/.path-memory；
 * - 沙箱 pin：分支 1/2 由 env 完全决定，绝不对 home 做存在性探测——
 *   测试设 PATH_MEMORY_ROOT 即保证零真实路径触碰（铁律执法面）；
 * - `~` 展开对齐 Pi getAgentDir；空白值不算覆盖；
 * - 全部经 config-guard.resolveStorageRoot 归一化（绝对路径）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  legacyPiStoreRoot,
  neutralDefaultRoot,
  resolveSharedStorageRoot,
} from "../../src/adapters/shared/storage-root.js";

function tmpHome(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `path-memory-ssr-${label}-`));
}

/** 记录 fileExists 调用的探针（沙箱 pin 断言用）。 */
function probeFor(home: string, existingFiles: string[] = []) {
  const probed: string[] = [];
  return {
    probed,
    probe: {
      homedir: () => home,
      fileExists: (candidate: string) => {
        probed.push(candidate);
        return existingFiles.includes(candidate);
      },
    },
  };
}

describe("resolveSharedStorageRoot four-branch priority", () => {
  it("branch 1: PATH_MEMORY_ROOT beats everything", () => {
    const home = tmpHome("b1");
    const { probed, probe } = probeFor(home);
    const decision = resolveSharedStorageRoot(
      { PATH_MEMORY_ROOT: "/tmp/ssr-explicit", PI_CODING_AGENT_DIR: "/tmp/ssr-agent" },
      probe,
    );
    assert.equal(decision.source, "PATH_MEMORY_ROOT");
    assert.equal(decision.storageRoot, path.resolve("/tmp/ssr-explicit"));
    assert.deepEqual(probed, [], "branch 1 never probes the filesystem");
  });

  it("branch 2: PI_CODING_AGENT_DIR appends workspace-memory", () => {
    const home = tmpHome("b2");
    const { probed, probe } = probeFor(home);
    const decision = resolveSharedStorageRoot({ PI_CODING_AGENT_DIR: "/tmp/ssr-agent" }, probe);
    assert.equal(decision.source, "PI_CODING_AGENT_DIR");
    assert.equal(decision.storageRoot, path.resolve("/tmp/ssr-agent/workspace-memory"));
    assert.deepEqual(probed, [], "branch 2 never probes the filesystem");
  });

  it("branch 3: an existing Pi store (registry/workspaces.json) is reused verbatim", () => {
    const home = tmpHome("b3");
    const piStore = legacyPiStoreRoot(() => home);
    const registryFile = path.join(piStore, "registry", "workspaces.json");
    const { probed, probe } = probeFor(home, [registryFile]);
    const decision = resolveSharedStorageRoot({}, probe);
    assert.equal(decision.source, "existing-pi-store");
    assert.equal(decision.storageRoot, piStore);
    assert.deepEqual(probed, [registryFile], "probes exactly the registry marker");
  });

  it("branch 4: fresh machine falls back to the neutral ~/.path-memory", () => {
    const home = tmpHome("b4");
    const { probe } = probeFor(home);
    const decision = resolveSharedStorageRoot({}, probe);
    assert.equal(decision.source, "path-memory-default");
    assert.equal(decision.storageRoot, neutralDefaultRoot(() => home));
    assert.equal(decision.storageRoot, path.join(home, ".path-memory"));
  });

  it("a Pi store dir without the registry marker does NOT count as existing", () => {
    const home = tmpHome("b3-empty");
    // 目录存在但 registry/workspaces.json 缺失 → 分支 4。
    fs.mkdirSync(legacyPiStoreRoot(() => home), { recursive: true });
    const decision = resolveSharedStorageRoot(
      {},
      { homedir: () => home }, // 真 fs.existsSync，但 home 是沙箱
    );
    assert.equal(decision.source, "path-memory-default");
  });
});

describe("resolveSharedStorageRoot hygiene", () => {
  it("sandbox pin: PATH_MEMORY_ROOT alone fully determines the root (no home involved)", () => {
    // 铁律执法面：测试环境仅设 PATH_MEMORY_ROOT 时，结果与 home 无关，
    // 且绝不触发任何存在性探测（probed 为空即证据）。
    const sandbox = tmpHome("pin");
    const { probed, probe } = probeFor("/nonexistent-home-never-touched");
    const decision = resolveSharedStorageRoot({ PATH_MEMORY_ROOT: sandbox }, probe);
    assert.equal(decision.storageRoot, sandbox);
    assert.deepEqual(probed, []);
    assert.ok(
      !decision.storageRoot.includes(".pi") && !decision.storageRoot.includes(".claude"),
      "sandbox root stays clear of real host dirs",
    );
  });

  it("blank env values are ignored (not treated as overrides)", () => {
    const home = tmpHome("blank");
    const { probe } = probeFor(home);
    const decision = resolveSharedStorageRoot(
      { PATH_MEMORY_ROOT: "   ", PI_CODING_AGENT_DIR: "" },
      probe,
    );
    assert.equal(decision.source, "path-memory-default");
  });

  it("tilde values expand against home (parity with Pi getAgentDir)", () => {
    const home = tmpHome("tilde");
    const { probe } = probeFor(home);
    const viaAgentDir = resolveSharedStorageRoot({ PI_CODING_AGENT_DIR: "~/agent" }, probe);
    assert.equal(viaAgentDir.storageRoot, path.join(home, "agent", "workspace-memory"));
    const viaExplicit = resolveSharedStorageRoot({ PATH_MEMORY_ROOT: "~/mem" }, probe);
    assert.equal(viaExplicit.storageRoot, path.join(home, "mem"));
  });

  it("results are always absolute (config-guard normalization)", () => {
    const home = tmpHome("abs");
    const { probe } = probeFor(home);
    for (const env of [
      { PATH_MEMORY_ROOT: "relative/root" },
      { PI_CODING_AGENT_DIR: "relative/agent" },
      {},
    ]) {
      const decision = resolveSharedStorageRoot(env, probe);
      assert.ok(path.isAbsolute(decision.storageRoot), JSON.stringify(env));
    }
  });
});
