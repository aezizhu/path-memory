/**
 * Pi 侧中央存储根解析（02-架构方案 §13／§15.3，03-完整开发计划 Phase 6；
 * CC-5 起委托共享 resolver——shared/storage-root.ts 四分支）。
 *
 * 优先级：
 * 1. Pi 用户级全局 settings（`<agentDir>/settings.json` 的
 *    `workspaceMemory.storageRoot` 键）覆盖——Pi 独有，仍为最高优先；
 *    项目配置无论是否可信一律不参与取值（core/policy/config-guard 契约）；
 * 2. 其余全部委托 `resolveSharedStorageRoot(env)` 四分支
 *   （PATH_MEMORY_ROOT → PI_CODING_AGENT_DIR → 既有 Pi store →
 *    ~/.path-memory）——两宿主同一条决策路径，同一个中央存储。
 *
 * agentDir 经 Pi 官方 `getAgentDir()` 解析（尊重 `PI_CODING_AGENT_DIR`，
 * 沙箱测试因此天然隔离，绝不触真实 `~/.pi/agent`）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveStorageRoot } from "../../core/policy/config-guard.js";
import { resolveSharedStorageRoot } from "../shared/storage-root.js";
import type { SharedStorageRootSource } from "../shared/storage-root.js";

export interface PiStorageRootDecision {
  /** Pi 配置目录（PI_CODING_AGENT_DIR 覆盖后的结果）。 */
  readonly agentDir: string;
  readonly storageRoot: string;
  /** 决策分支：Pi user-settings 覆盖，或共享 resolver 四分支之一。 */
  readonly source: "user-settings" | SharedStorageRootSource;
  /** agentDir 是否为真实 `~/.pi/agent`（沙箱断言与 doctor 报告用）。 */
  readonly isRealUserAgentDir: boolean;
}

/** 读取用户级 settings.json 的 workspaceMemory.storageRoot 覆盖（容错）。 */
function readUserStorageRootOverride(agentDir: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8");
    const parsed = JSON.parse(raw) as {
      workspaceMemory?: { storageRoot?: unknown };
    };
    const override = parsed.workspaceMemory?.storageRoot;
    return typeof override === "string" && override.trim().length > 0 ? override : null;
  } catch {
    return null;
  }
}

export function resolvePiStorageRoot(
  env: NodeJS.ProcessEnv = process.env,
): PiStorageRootDecision {
  const agentDir = path.resolve(getAgentDir());
  const realAgentDir = path.resolve(os.homedir(), ".pi", "agent");
  const isRealUserAgentDir = agentDir === realAgentDir;
  const override = readUserStorageRootOverride(agentDir);
  if (override !== null) {
    // 覆盖值仍经 config-guard 归一化（项目配置零参与）。
    return {
      agentDir,
      storageRoot: resolveStorageRoot(override, null).storageRoot,
      source: "user-settings",
      isRealUserAgentDir,
    };
  }
  const shared = resolveSharedStorageRoot(env);
  return {
    agentDir,
    storageRoot: shared.storageRoot,
    source: shared.source,
    isRealUserAgentDir,
  };
}
