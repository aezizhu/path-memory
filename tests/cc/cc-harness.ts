/**
 * CC hook 测试 harness（CC-2 Exit Gate：合成 stdin 驱动 hook 二进制）。
 *
 * - 被测对象＝dist/ 下的纯 node 产物（生产冷启动同一路径；test:cc 脚本
 *   先 npm run build）；
 * - 沙箱铁律：每个测试文件独立 mkdtemp，PATH_MEMORY_ROOT 指向沙箱——
 *   绝不读写真实 ~/.pi/agent、~/.claude 与任何真实记忆路径；
 * - 环境消毒：显式清除 PI_CODING_AGENT_DIR 与 PI_WSM_*（宿主测试环境
 *   自身可能设有），CLAUDE_CODE_ENTRYPOINT 固定为 "cli"（交互基线）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ENV_EXPECTED_WORKSPACE,
  ENV_HANDOFF_DEPTH,
  ENV_HANDOFF_FILE,
  ENV_HANDOFF_ID,
} from "../../src/collaboration/handoff-protocol.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SOURCE_ROOT = path.resolve(HERE, "..", "..");

const DIST_CC = path.join(SOURCE_ROOT, "dist", "src", "adapters", "claude-code");
export const HOOK_SESSION_START = path.join(DIST_CC, "hooks", "session-start.js");
export const HOOK_USER_PROMPT_SUBMIT = path.join(DIST_CC, "hooks", "user-prompt-submit.js");
export const HOOK_PRE_TOOL_USE = path.join(DIST_CC, "hooks", "pre-tool-use.js");
export const HOOK_SESSION_END = path.join(DIST_CC, "hooks", "session-end.js");
export const STATUSLINE_BIN = path.join(DIST_CC, "statusline.js");

/** dist 缺失时立即失败并指明修复命令（避免误跑旧产物的假绿）。 */
export function assertDistBuilt(): void {
  if (!fs.existsSync(HOOK_SESSION_START)) {
    throw new Error(`dist hook binaries missing (${HOOK_SESSION_START})——run \`npm run build\` first (npm run test:cc does this)`);
  }
}

export interface CcSandbox {
  readonly root: string;
  readonly storageRoot: string;
  readonly workspace: string;
}

/** 独立临时沙箱（storage ＋ 一个业务工作区目录）。 */
export function makeSandbox(label: string): CcSandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `path-memory-cc-${label}-`));
  const storageRoot = path.join(root, "storage");
  const workspace = path.join(root, "ws");
  fs.mkdirSync(storageRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return { root, storageRoot, workspace };
}

/** 沙箱化子进程环境（PATH_MEMORY_ROOT＝沙箱；宿主残留变量清除）。 */
export function sandboxEnv(
  storageRoot: string,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_CODING_AGENT_DIR;
  delete env[ENV_HANDOFF_ID];
  delete env[ENV_HANDOFF_FILE];
  delete env[ENV_HANDOFF_DEPTH];
  delete env[ENV_EXPECTED_WORKSPACE];
  env.PATH_MEMORY_ROOT = storageRoot;
  env.CLAUDE_CODE_ENTRYPOINT = "cli";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

export interface HookRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** stdout 解析为 JSON（空输出／非 JSON → null）。 */
  readonly json: Record<string, unknown> | null;
}

/** 以纯 node 跑一个 dist hook／statusline，stdin＝合成 JSON。 */
export function runCcBinary(script: string, stdinValue: unknown, env: NodeJS.ProcessEnv): HookRun {
  const result = spawnSync(process.execPath, [script], {
    input: stdinValue === undefined ? "" : JSON.stringify(stdinValue),
    encoding: "utf-8",
    env,
    timeout: 60_000,
  });
  let json: Record<string, unknown> | null = null;
  const trimmed = (result.stdout ?? "").trim();
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", json };
}

/** hookSpecificOutput 访问助手（shape 失配返回 null，由断言报清楚）。 */
export function hookSpecificOutput(
  run: HookRun,
): { hookEventName?: string; additionalContext?: string } | null {
  const value = run.json?.hookSpecificOutput;
  return typeof value === "object" && value !== null
    ? (value as { hookEventName?: string; additionalContext?: string })
    : null;
}
