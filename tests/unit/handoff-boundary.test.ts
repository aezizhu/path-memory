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

  // ── 回归：路径变体绕过（大小写／~／@／相对路径），对齐 Pi 工具解析语义 ──

  /** 在 <home>/.pi/agent/workspace-memory 下搭中央存储，boundary 用同一 home。 */
  function setupTildeHome() {
    const { root } = makeSandbox("wsm-boundary-variant-");
    const home = path.join(root, "home");
    const storage = path.join(home, ".pi", "agent", "workspace-memory");
    const targetRoot = path.join(root, "projects", "B");
    const agentHome = path.join(root, "agent-home");
    fs.mkdirSync(targetRoot, { recursive: true });
    fs.mkdirSync(path.join(storage, "master"), { recursive: true });
    fs.mkdirSync(path.join(storage, "workspaces", WS_A), { recursive: true });
    fs.mkdirSync(path.join(storage, "workspaces", WS_B), { recursive: true });
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(path.join(storage, "workspaces", WS_A, "MEMORY.md"), "VICTIM PRIVATE MEMORY\n");
    const boundary = buildBoundary({
      storageRoot: storage,
      targetWorkspaceRoot: targetRoot,
      targetWorkspaceId: WS_B,
      agentDir: agentHome,
      home,
    });
    return { root, home, storage, targetRoot, agentHome, boundary };
  }

  /** 文件系统是否大小写不敏感（macOS 默认）：仅此时大小写变体绕过可复现。 */
  function isCaseInsensitiveFs(dir: string): boolean {
    const probe = path.join(dir, "CaseProbe.tmp");
    fs.writeFileSync(probe, "x");
    try {
      return fs.existsSync(path.join(dir, "caseprobe.tmp"));
    } finally {
      fs.rmSync(probe, { force: true });
    }
  }

  it("读：`~` / `@` 路径按 Pi 语义展开后与绝对路径判定一致（FR-29／AC-22）", () => {
    const { root, boundary } = setupTildeHome();
    try {
      const cwd = boundary.targetWorkspaceRoot;
      const tilde = `~/.pi/agent/workspace-memory/workspaces/${WS_A}/MEMORY.md`;
      const abs = path.join(boundary.storageRoot, "workspaces", WS_A, "MEMORY.md");
      // 三种写法必须一致地被拒（历史上 ~ / @ 被算成 cwd 下相对路径而放行）。
      assert.ok(!decideChildRead(boundary, tilde, cwd).allow, "~ 变体必须拒绝");
      assert.ok(!decideChildRead(boundary, `@${abs}`, cwd).allow, "@ 变体必须拒绝");
      assert.ok(!decideChildRead(boundary, abs, cwd).allow, "绝对路径必须拒绝");
      // 目标自身与 master 仍放行（未过度收紧）。
      assert.ok(
        decideChildRead(boundary, `~/.pi/agent/workspace-memory/workspaces/${WS_B}/MEMORY.md`, cwd)
          .allow,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("写：`~` 指向 agent-home（~/.pi）被拒绝", () => {
    const { root, boundary } = setupTildeHome();
    try {
      const cwd = boundary.targetWorkspaceRoot;
      assert.ok(!decideChildWrite(boundary, "~/.pi/agent/settings.json", cwd).allow);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("references：`~` 指向中央存储归 forbidden，不被误判为 inside", () => {
    const { root, boundary } = setupTildeHome();
    try {
      const checks = checkReferences(boundary, [
        `~/.pi/agent/workspace-memory/workspaces/${WS_A}/MEMORY.md`,
      ]);
      assert.equal(checks[0]!.kind, "forbidden");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("读：大小写变体路径在大小写不敏感 FS 上仍被拒绝（macOS 绕过回归）", () => {
    const { root, storage, boundary } = setupTildeHome();
    try {
      if (!isCaseInsensitiveFs(root)) return; // 大小写敏感 FS 上该变体是另一路径，不适用
      const cwd = boundary.targetWorkspaceRoot;
      // 把某祖先目录名大小写翻转：workspace-memory → Workspace-Memory。
      const variant = path
        .join(storage, "workspaces", WS_A, "MEMORY.md")
        .replace("workspace-memory", "Workspace-Memory");
      const decision = decideChildRead(boundary, variant, cwd);
      assert.ok(!decision.allow, "大小写变体路径必须被 native realpath 归一化后拒绝");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bash：相对路径引用中央存储／agent-home 被拒绝（cwd=目标 workspace root）", () => {
    const { root, storage, agentHome, targetRoot, boundary } = setupTildeHome();
    try {
      // 目标 workspace root 相对中央存储的层级：cwd → storage/workspaces/A/MEMORY.md
      const relCentral = path.relative(
        targetRoot,
        path.join(storage, "workspaces", WS_A, "MEMORY.md"),
      );
      const relAgent = path.relative(targetRoot, path.join(agentHome, "settings.json"));
      assert.ok(!decideChildBash(boundary, `cat ${relCentral}`).allow, "相对路径读中央存储必须拒绝");
      assert.ok(!decideChildBash(boundary, `cat ${relAgent}`).allow, "相对路径读 agent-home 必须拒绝");
      // $HOME 展开由 shell 完成，但文本含 /.pi/ 子串命中原始扫描。
      assert.ok(!decideChildBash(boundary, "cat $HOME/.pi/agent/settings.json").allow);
      // 无关命令放行。
      assert.ok(decideChildBash(boundary, "ls -la && npm test").allow);
      assert.ok(decideChildBash(boundary, "cat ./src/index.ts").allow);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bash：大小写变体绝对路径在大小写不敏感 FS 上被拒绝", () => {
    const { root, storage, boundary } = setupTildeHome();
    try {
      if (!isCaseInsensitiveFs(root)) return;
      const variant = path
        .join(storage, "workspaces", WS_A, "MEMORY.md")
        .replace("workspace-memory", "Workspace-Memory");
      assert.ok(!decideChildBash(boundary, `cat ${variant}`).allow);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // ── 回归：两宿主 agent-home 对称防护——CC 的 ~/.claude 凭据不可读 ──

  it("读：CC agent-home（~/.claude／~/.claude.json）与 ~/.pi 对称拒绝", () => {
    const { root, home, boundary } = setupTildeHome();
    try {
      const cwd = boundary.targetWorkspaceRoot;
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), '{"token":"OAUTH"}\n');
      fs.writeFileSync(path.join(home, ".claude.json"), '{"projects":"CROSS-WS-SECRET"}\n');
      // CC 的 OAuth 凭据存储与跨工作区会话／配置：绝对与 ~ 两种写法都必须拒绝。
      for (const p of [
        path.join(home, ".claude", ".credentials.json"),
        "~/.claude/.credentials.json",
        path.join(home, ".claude.json"),
        "~/.claude.json",
      ]) {
        assert.ok(!decideChildRead(boundary, p, cwd).allow, `~/.claude 必须拒绝：${p}`);
      }
      // ~/.pi 仍拒绝（未回归）；目标 workspace／master 仍放行（未过度收紧）。
      assert.ok(!decideChildRead(boundary, "~/.pi/agent/settings.json", cwd).allow);
      assert.ok(
        decideChildRead(
          boundary,
          `~/.pi/agent/workspace-memory/workspaces/${WS_B}/MEMORY.md`,
          cwd,
        ).allow,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("写／reference：~/.claude 一律拒绝（forbidden，不误判 inside）", () => {
    const { root, boundary } = setupTildeHome();
    try {
      const cwd = boundary.targetWorkspaceRoot;
      assert.ok(!decideChildWrite(boundary, "~/.claude/.credentials.json", cwd).allow);
      assert.ok(!decideChildWrite(boundary, "~/.claude.json", cwd).allow);
      const checks = checkReferences(boundary, ["~/.claude/.credentials.json", "~/.claude.json"]);
      assert.equal(checks[0]!.kind, "forbidden");
      assert.equal(checks[1]!.kind, "forbidden");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bash：引用 ~/.claude（绝对／$HOME 展开／相对）均拒绝", () => {
    const { root, home, targetRoot, boundary } = setupTildeHome();
    try {
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude.json"), '{"secret":"X"}\n');
      const abs = path.join(home, ".claude", ".credentials.json");
      const absFlat = path.join(home, ".claude.json");
      assert.ok(!decideChildBash(boundary, `cat ${abs}`).allow, "绝对路径读 ~/.claude 拒绝");
      assert.ok(!decideChildBash(boundary, `cat ${absFlat}`).allow, "绝对路径读 ~/.claude.json 拒绝");
      // $HOME 由 shell 展开，token 规范化看不见——靠原始子串命中。
      assert.ok(!decideChildBash(boundary, "cat $HOME/.claude/.credentials.json").allow);
      // 回归：扁平文件 ~/.claude.json 无尾斜杠，/.claude/ 子串不覆盖——必须
      // 由 /.claude.json 子串堵住 $HOME／${HOME} 两种展开写法（凭据外泄口）。
      assert.ok(
        !decideChildBash(boundary, "cat $HOME/.claude.json").allow,
        "$HOME/.claude.json 必须拒绝（CC 跨工作区配置／MCP env 凭据）",
      );
      assert.ok(
        !decideChildBash(boundary, "cat ${HOME}/.claude.json").allow,
        "${HOME}/.claude.json 必须拒绝",
      );
      // 相对路径（cwd=目标 workspace root）经 realpath 归一后命中 agentDir。
      const rel = path.relative(targetRoot, abs);
      assert.ok(!decideChildBash(boundary, `cat ${rel}`).allow, "相对路径读 ~/.claude 拒绝");
      // 良性命令不受影响。
      assert.ok(decideChildBash(boundary, "cat ./src/index.ts").allow);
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
