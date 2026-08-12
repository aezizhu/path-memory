/**
 * CC 侧 runtime 装配唯一 seam（CC adapter 计划 §文件树／§一段话架构）。
 *
 * CC hooks／statusline／MCP server 都是短生命进程：每次调用经
 * `buildCcRuntime` 从中央存储重建 runtime——正是 Pi "每 session_start
 * 重建" 规则的高频版。多进程安全由存储层保证（AtomicLockCoordinator
 * 跨进程锁＋原子写＋CAS）。
 *
 * storage root（CC-2 暂用既有 Pi 链，CC-5 换 shared resolver 四分支）：
 * 1. `PATH_MEMORY_ROOT`（显式覆盖＋测试沙箱旋钮）；
 * 2. `PI_CODING_AGENT_DIR` 已设 → `<dir>/workspace-memory`（Pi 沙箱内的
 *    CC 进程自动同沙箱）；
 * 3. 默认 `~/.pi/agent/workspace-memory`（config-guard 生产默认——记忆
 *    绝不放 `$CLAUDE_CONFIG_DIR`，否则同目录在两宿主分裂成两个 Agent）。
 * 全部经 `config-guard.resolveStorageRoot` 归一化，项目配置零参与。
 */
import path from "node:path";
import { resolveStorageRoot } from "../../core/policy/config-guard.js";
import { WorkspaceMemoryRuntime } from "../shared/runtime.js";
import type { RuntimeAccess } from "../shared/runtime.js";
import { CcConfirmation, CcHostContext, CcStatus } from "./cc-ports.js";

export type CcStorageRootSource = "PATH_MEMORY_ROOT" | "PI_CODING_AGENT_DIR" | "default";

export interface CcStorageRootDecision {
  readonly storageRoot: string;
  readonly source: CcStorageRootSource;
}

export function resolveCcStorageRoot(env: NodeJS.ProcessEnv = process.env): CcStorageRootDecision {
  const explicit = env.PATH_MEMORY_ROOT;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return {
      storageRoot: resolveStorageRoot(explicit, null).storageRoot,
      source: "PATH_MEMORY_ROOT",
    };
  }
  const agentDir = env.PI_CODING_AGENT_DIR;
  if (typeof agentDir === "string" && agentDir.trim().length > 0) {
    return {
      storageRoot: resolveStorageRoot(path.join(agentDir, "workspace-memory"), null).storageRoot,
      source: "PI_CODING_AGENT_DIR",
    };
  }
  return { storageRoot: resolveStorageRoot(null, null).storageRoot, source: "default" };
}

export interface CcRuntimeSpec {
  readonly cwd: string;
  /** hook stdin 的 session_id；MCP server 内为 null。 */
  readonly sessionId: string | null;
  readonly permissionMode?: string | null;
  /** 缺省 "full"（SessionStart 语义）；statusline／PreToolUse 传 "read-only"。 */
  readonly access?: RuntimeAccess;
  /**
   * gate-token 握手的工具入参（CC-3）：MCP server 每 tools/call 传原始
   * arguments，CcConfirmation 据此重算 hash 消费 PreToolUse 签发的 token。
   * hooks／statusline 缺省 null——确认面恒 fail closed。
   */
  readonly gateToolInput?: Record<string, unknown> | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly clock?: () => number;
}

export interface CcRuntimeBuild {
  readonly runtime: WorkspaceMemoryRuntime;
  readonly storageRoot: string;
  readonly storageSource: CcStorageRootSource;
  readonly host: CcHostContext;
  readonly status: CcStatus;
  readonly confirmation: CcConfirmation;
}

/**
 * 每进程一次的 runtime 装配。`WorkspaceMemoryRuntime.create` 绝不抛出
 * （失败落 degraded／unavailable），因此本函数同样绝不抛出。
 */
export function buildCcRuntime(spec: CcRuntimeSpec): CcRuntimeBuild {
  const env = spec.env ?? process.env;
  const rootDecision = resolveCcStorageRoot(env);
  const host = new CcHostContext({
    cwd: spec.cwd,
    sessionId: spec.sessionId,
    permissionMode: spec.permissionMode ?? null,
    env,
  });
  const status = new CcStatus();
  const confirmation = new CcConfirmation({
    storageRoot: rootDecision.storageRoot,
    toolInput: spec.gateToolInput ?? null,
    ...(spec.clock ? { now: spec.clock } : {}),
  });
  const runtime = WorkspaceMemoryRuntime.create({
    storageRoot: rootDecision.storageRoot,
    cwd: spec.cwd,
    host,
    confirmation,
    ...(spec.clock ? { clock: spec.clock } : {}),
    access: spec.access ?? "full",
  });
  return {
    runtime,
    storageRoot: rootDecision.storageRoot,
    storageSource: rootDecision.source,
    host,
    status,
    confirmation,
  };
}
