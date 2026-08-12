/**
 * 共享中央存储根解析（CC adapter 计划 §共享中央存储；CC-5）。
 *
 * 头号不变量的存储面：**一个 host-neutral 中央存储**——同一个目录，无论
 * 从 Pi 还是 CC 进入，都是同一个 Agent、同一份记忆。记忆绝不放
 * `$CLAUDE_CONFIG_DIR`（否则同目录在两宿主分裂成两个 Agent）。
 *
 * 四分支优先级（全部经 config-guard.resolveStorageRoot 归一化，项目
 * 配置零参与）：
 * 1. `PATH_MEMORY_ROOT` env——显式覆盖＋测试沙箱旋钮；
 * 2. `PI_CODING_AGENT_DIR` 已设 → `<dir>/workspace-memory`——Pi 沙箱内
 *    的 CC 进程自动同沙箱；
 * 3. 既有 Pi store 存在（`~/.pi/agent/workspace-memory/registry/
 *    workspaces.json`）→ 直接用：现有 Pi 用户零迁移即得跨宿主共享；
 * 4. 中性默认 `~/.path-memory`（全新安装）。
 *
 * 分支 1/2 完全由 env 决定，绝不探测真实 home（沙箱铁律的执法面：
 * 测试设 PATH_MEMORY_ROOT 即保证零真实路径触碰）；分支 3/4 的 home 与
 * 存在性探测可注入（probe），生产默认 os.homedir/fs.existsSync。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStorageRoot } from "../../core/policy/config-guard.js";

/** 决策分支标签（doctor 双宿主报告用；Pi 侧另有 "user-settings" 最高优先）。 */
export type SharedStorageRootSource =
  | "PATH_MEMORY_ROOT"
  | "PI_CODING_AGENT_DIR"
  | "existing-pi-store"
  | "path-memory-default";

export interface SharedStorageRootDecision {
  readonly storageRoot: string;
  readonly source: SharedStorageRootSource;
}

/** 分支 3/4 的探测注入面（测试指向假 home，绝不触真实 `~/.pi`）。 */
export interface SharedStorageRootProbe {
  readonly homedir?: () => string;
  readonly fileExists?: (candidate: string) => boolean;
}

/** 既有 Pi store 根（分支 3 候选）。 */
export function legacyPiStoreRoot(homedir: () => string = os.homedir): string {
  return path.join(homedir(), ".pi", "agent", "workspace-memory");
}

/** `~`／`~/x` 展开（对齐 Pi getAgentDir 的 expandTildePath 语义）。 */
function expandTilde(value: string, homedir: () => string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value;
}

/** 中性默认根（分支 4；全新安装）。 */
export function neutralDefaultRoot(homedir: () => string = os.homedir): string {
  return path.join(homedir(), ".path-memory");
}

export function resolveSharedStorageRoot(
  env: NodeJS.ProcessEnv = process.env,
  probe: SharedStorageRootProbe = {},
): SharedStorageRootDecision {
  const homedir = probe.homedir ?? os.homedir;

  // 分支 1：显式覆盖（测试沙箱旋钮）。空白值不算覆盖。
  const explicit = env.PATH_MEMORY_ROOT;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return {
      storageRoot: resolveStorageRoot(expandTilde(explicit, homedir), null).storageRoot,
      source: "PATH_MEMORY_ROOT",
    };
  }

  // 分支 2：Pi 沙箱／自定义 agentDir 内的 CC 进程自动同沙箱（`~` 展开
  // 对齐 Pi getAgentDir，保证与 Pi 侧解析同一目录）。
  const agentDir = env.PI_CODING_AGENT_DIR;
  if (typeof agentDir === "string" && agentDir.trim().length > 0) {
    return {
      storageRoot: resolveStorageRoot(
        path.join(expandTilde(agentDir, homedir), "workspace-memory"),
        null,
      ).storageRoot,
      source: "PI_CODING_AGENT_DIR",
    };
  }

  // 分支 3：既有 Pi 用户零迁移即得跨宿主共享。仅在前两分支都未命中时
  // 才对 home 下的路径做存在性探测（沙箱环境绝不走到这里）。
  const fileExists = probe.fileExists ?? fs.existsSync;
  const piStore = legacyPiStoreRoot(homedir);
  if (fileExists(path.join(piStore, "registry", "workspaces.json"))) {
    return {
      storageRoot: resolveStorageRoot(piStore, null).storageRoot,
      source: "existing-pi-store",
    };
  }

  // 分支 4：中性默认（全新安装——不制造对任一宿主目录的依赖）。
  return {
    storageRoot: resolveStorageRoot(neutralDefaultRoot(homedir), null).storageRoot,
    source: "path-memory-default",
  };
}
