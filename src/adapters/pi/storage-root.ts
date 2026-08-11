/**
 * Pi 侧中央存储根解析（02-架构方案 §13／§15.3，03-完整开发计划 Phase 6）。
 *
 * - storageRoot 默认＝`<agentDir>/workspace-memory`；agentDir 经 Pi 官方
 *   `getAgentDir()` 解析（尊重 `PI_CODING_AGENT_DIR`，沙箱测试因此天然
 *   隔离，绝不触真实 `~/.pi/agent`）；
 * - 仅接受 Pi 用户级全局 settings（`<agentDir>/settings.json` 的
 *   `workspaceMemory.storageRoot` 键）覆盖；项目配置无论是否可信一律
 *   不参与取值（core/policy/config-guard 契约）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveStorageRoot } from "../../core/policy/config-guard.js";

export interface PiStorageRootDecision {
  /** Pi 配置目录（PI_CODING_AGENT_DIR 覆盖后的结果）。 */
  readonly agentDir: string;
  readonly storageRoot: string;
  /** 覆盖来源：默认路径或用户级 settings 键。 */
  readonly source: "default" | "user-settings";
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

export function resolvePiStorageRoot(): PiStorageRootDecision {
  const agentDir = path.resolve(getAgentDir());
  const override = readUserStorageRootOverride(agentDir);
  // 默认根挂在 agentDir 下（而非硬编码 os.homedir()），使 PI_CODING_AGENT_DIR
  // 沙箱自动携带存储根；覆盖值仍经 config-guard 归一化（项目配置零参与）。
  const decision = resolveStorageRoot(override ?? path.join(agentDir, "workspace-memory"), null);
  const realAgentDir = path.resolve(os.homedir(), ".pi", "agent");
  return {
    agentDir,
    storageRoot: decision.storageRoot,
    source: override !== null ? "user-settings" : "default",
    isRealUserAgentDir: agentDir === realAgentDir,
  };
}
