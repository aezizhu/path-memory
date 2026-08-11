/**
 * 路径安全测试（03 Phase 5 安全清单：symlink escape／`..` traversal／
 * malicious workspace ID；§11.2／NFR-02）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { assertInsideRoot, assertOutsideRoots, PathEscapeError } from "../../src/storage/path-guard.js";
import { asWorkspaceId } from "../../src/core/domain/ids.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import { makeGovernanceHarness } from "../unit/governance-harness.js";

describe("`..` path traversal", () => {
  it("assertInsideRoot 拒绝 ../ 逃逸", () => {
    const h = makeGovernanceHarness();
    try {
      assert.throws(
        () => assertInsideRoot(h.storageRoot, path.join(h.storageRoot, "..", "outside.md")),
        PathEscapeError,
      );
      // 合法内部路径通过。
      const ok = assertInsideRoot(h.storageRoot, path.join(h.storageRoot, "workspaces"));
      assert.ok(ok.length > 0);
    } finally {
      h.cleanup();
    }
  });

  it("export 目标经 canonicalize 后再判定：../ 绕不过禁写区", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      // 表面在 root 下，canonical 后落入业务项目目录。
      const sneaky = path.join(h.root, "out", "..", "project-a", "leak.md");
      const result = await h.governance.exportMemory({
        targetPath: sneaky,
        content: "x",
        reason: "r",
      });
      assert.equal(result.ok, false);
      assert.equal(fs.existsSync(path.join(h.projectDir, "leak.md")), false);
    } finally {
      h.cleanup();
    }
  });
});

describe("symlink escape", () => {
  it("workspace 目录被替换为指向外部的符号链接 → 治理写入拒绝", async () => {
    const h = makeGovernanceHarness();
    try {
      // 先正常写一版。
      const first = await h.governance.write({
        target: { layer: "workspace", file: "MEMORY.md" },
        workspaceId: h.id,
        content: "v1\n",
        baseRevision: 0,
        intent: { kind: "explicit-user-request", reason: "r" },
        mutation: "append",
        reason: "r",
        actor: "user",
      });
      assert.equal(first.ok, true);

      // 攻击：把 workspace 目录换成指向中央根之外的符号链接。
      const wsDir = h.workspace.layout.workspaceDir(h.id);
      const outside = path.join(h.root, "outside-target");
      fs.mkdirSync(outside, { recursive: true });
      fs.cpSync(wsDir, outside, { recursive: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.symlinkSync(outside, wsDir);

      const attacked = await h.governance.write({
        target: { layer: "workspace", file: "MEMORY.md" },
        workspaceId: h.id,
        content: "泄漏到外部\n",
        baseRevision: first.revision!,
        intent: { kind: "explicit-user-request", reason: "r" },
        mutation: "append",
        reason: "r",
        actor: "user",
      });
      assert.equal(attacked.ok, false, "符号链接把写入导向中央根之外必须被拒");
      assert.match(attacked.error ?? "", /escape|write failed/i);
      assert.equal(
        fs.readFileSync(path.join(outside, "MEMORY.md"), "utf-8"),
        "v1\n",
        "外部目标不得被写入",
      );
    } finally {
      h.cleanup();
    }
  });

  it("export 目标为指向业务项目目录的符号链接 → 拒绝", async () => {
    const h = makeGovernanceHarness({ confirmationScript: ["approve"] });
    try {
      const linkDir = path.join(h.root, "innocent");
      fs.symlinkSync(h.projectDir, linkDir);
      const result = await h.governance.exportMemory({
        targetPath: path.join(linkDir, "leak.md"),
        content: "x",
        reason: "r",
      });
      assert.equal(result.ok, false);
      assert.equal(fs.existsSync(path.join(h.projectDir, "leak.md")), false);
    } finally {
      h.cleanup();
    }
  });

  it("assertOutsideRoots 对符号链接化的禁写根同样生效", () => {
    const h = makeGovernanceHarness();
    try {
      const link = path.join(h.root, "alias-to-project");
      fs.symlinkSync(h.projectDir, link);
      assert.throws(
        () =>
          assertOutsideRoots(path.join(link, "x.md"), [
            { root: h.projectDir, label: "workspace project" },
          ]),
        PathEscapeError,
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("malicious workspace ID（§11.2：ID 只能是验证后的 UUID）", () => {
  const evil = [
    "../../../etc",
    "..%2f..%2fetc",
    "master",
    "a; rm -rf /",
    "00000000-0000-0000-0000-00000000000g",
    "",
  ];

  it("asWorkspaceId 全部拒绝", () => {
    for (const id of evil) {
      assert.equal(asWorkspaceId(id), null, `必须拒绝：${id}`);
    }
  });

  it("store 运行时防线：非 UUID id 的读写全部拒绝且零落盘", async () => {
    const h = makeGovernanceHarness();
    try {
      for (const id of evil) {
        const forced = id as WorkspaceId; // 模拟绕过类型系统的注入
        const load = h.workspace.load(forced);
        assert.equal(load.ok, false);
        const write = h.workspace.write({
          workspaceId: forced,
          fileName: "MEMORY.md",
          content: "x",
          baseRevision: 0,
          reason: "r",
        });
        assert.equal(write.ok, false);
        const governed = await h.governance.write({
          target: { layer: "workspace", file: "MEMORY.md" },
          workspaceId: forced,
          content: "x",
          baseRevision: 0,
          intent: { kind: "explicit-user-request", reason: "r" },
          mutation: "append",
          reason: "r",
          actor: "user",
        });
        assert.equal(governed.ok, false);
      }
      // 目录注入未发生。
      assert.equal(fs.existsSync(path.join(h.root, "etc")), false);
      assert.equal(
        fs.existsSync(path.join(h.storageRoot, "workspaces", "master")),
        false,
      );
    } finally {
      h.cleanup();
    }
  });
});
