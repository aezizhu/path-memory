/**
 * 三层数据边界第 1 层判定函数（02-架构方案 §10.3；AC-22 的核心逻辑）：
 * - 读：storageRoot 下仅 master/ 与目标 workspace 目录可读，其余拒绝；
 *   agent-home（~/.pi／PI_CODING_AGENT_DIR）拒绝；目标项目与普通路径放行；
 * - 写：storageRoot／agent-home 一律拒绝（Master 不可写）；仅目标项目内放行；
 * - bash：命令文本含敏感根路径即拒绝；
 * - symlink 逃逸经 realpath 收敛后拦截。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildBoundary,
  checkReferences,
  decideChildBash,
  decideChildRead,
  decideChildWrite,
} from "../../src/collaboration/data-boundary.js";
import { makeSandbox, WS_A, WS_B } from "./handoff-fixtures.js";

function setup() {
  const { root, storage } = makeSandbox("wsm-handoff-boundary-");
  const targetRoot = path.join(root, "projects", "B");
  const agentHome = path.join(root, "agent-home");
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.mkdirSync(path.join(storage, "master"), { recursive: true });
  fs.mkdirSync(path.join(storage, "workspaces", WS_A), { recursive: true });
  fs.mkdirSync(path.join(storage, "workspaces", WS_B), { recursive: true });
  fs.mkdirSync(agentHome, { recursive: true });
  const boundary = buildBoundary({
    storageRoot: storage,
    targetWorkspaceRoot: targetRoot,
    targetWorkspaceId: WS_B,
    agentDir: agentHome,
  });
  return { root, storage, targetRoot, agentHome, boundary };
}

describe("handoff 子进程数据边界（§10.3 第 1/2 层）", () => {
  it("读：master 与目标 workspace 允许；其他 workspace／registry／handoffs 拒绝", () => {
    const { root, storage, targetRoot, boundary } = setup();
    try {
      const cwd = targetRoot;
      assert.ok(decideChildRead(boundary, path.join(storage, "master", "USER.md"), cwd).allow);
      assert.ok(
        decideChildRead(boundary, path.join(storage, "workspaces", WS_B, "MEMORY.md"), cwd).allow,
      );
      // AC-22 核心：其他 workspace（A）私有 memory 拒绝。
      const deniedA = decideChildRead(
        boundary,
        path.join(storage, "workspaces", WS_A, "MEMORY.md"),
        cwd,
      );
      assert.ok(!deniedA.allow);
      for (const p of [
        path.join(storage, "registry", "workspaces.json"),
        path.join(storage, "handoffs", "pending"),
        path.join(storage, "audit", "2026-08.jsonl"),
      ]) {
        assert.ok(!decideChildRead(boundary, p, cwd).allow, `必须拒绝：${p}`);
      }
      // 目标项目内与无关路径放行。
      assert.ok(decideChildRead(boundary, path.join(targetRoot, "src", "x.ts"), cwd).allow);
      assert.ok(decideChildRead(boundary, path.join(root, "unrelated.txt"), cwd).allow);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("读：agent-home（PI_CODING_AGENT_DIR／~/.pi）拒绝", () => {
    const { root, agentHome, targetRoot, boundary } = setup();
    try {
      const denied = decideChildRead(boundary, path.join(agentHome, "settings.json"), targetRoot);
      assert.ok(!denied.allow);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("symlink 逃逸：目标项目内指向其他 workspace 的软链被 realpath 拦截", () => {
    const { root, storage, targetRoot, boundary } = setup();
    try {
      const secret = path.join(storage, "workspaces", WS_A, "MEMORY.md");
      fs.writeFileSync(secret, "A private\n");
      const link = path.join(targetRoot, "innocent.md");
      fs.symlinkSync(secret, link);
      const denied = decideChildRead(boundary, link, targetRoot);
      assert.ok(!denied.allow, "symlink 指向他人私有 memory 必须被拒绝");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("写：storageRoot（含 master）与目标项目外一律拒绝；项目内允许", () => {
    const { root, storage, targetRoot, boundary } = setup();
    try {
      const cwd = targetRoot;
      assert.ok(!decideChildWrite(boundary, path.join(storage, "master", "MEMORY.md"), cwd).allow);
      assert.ok(
        !decideChildWrite(boundary, path.join(storage, "workspaces", WS_B, "MEMORY.md"), cwd).allow,
        "即使是目标自身的中央记忆目录也不可经文件工具直写",
      );
      assert.ok(!decideChildWrite(boundary, path.join(root, "outside.txt"), cwd).allow);
      assert.ok(decideChildWrite(boundary, path.join(targetRoot, "out.txt"), cwd).allow);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bash：命令文本包含 storageRoot／agent-home／~/.pi 即拒绝", () => {
    const { root, storage, agentHome, boundary } = setup();
    try {
      assert.ok(!decideChildBash(boundary, `cat ${storage}/master/USER.md`).allow);
      assert.ok(!decideChildBash(boundary, `ls ${agentHome}`).allow);
      assert.ok(!decideChildBash(boundary, "cat ~/.pi/agent/settings.json").allow);
      assert.ok(!decideChildBash(boundary, "grep x /Users/nobody/.pi/agent/x").allow);
      assert.ok(decideChildBash(boundary, "ls -la && npm test").allow);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("references 分类：inside／escape／forbidden（§10.3 第 2 层）", () => {
    const { root, storage, targetRoot, boundary } = setup();
    try {
      const inside = path.join(targetRoot, "doc.md");
      fs.writeFileSync(inside, "x\n");
      const outside = path.join(root, "elsewhere.md");
      fs.writeFileSync(outside, "y\n");
      const checks = checkReferences(boundary, [
        inside,
        outside,
        path.join(storage, "registry", "workspaces.json"),
      ]);
      assert.equal(checks[0]!.kind, "inside");
      assert.equal(checks[1]!.kind, "escape");
      assert.equal(checks[2]!.kind, "forbidden");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
