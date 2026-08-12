/**
 * CC 侧 runtime 装配唯一 seam（CC adapter 计划 §文件树／§一段话架构）。
 *
 * CC hooks／statusline／MCP server 都是短生命进程：每次调用经
 * `buildCcRuntime` 从中央存储重建 runtime——正是 Pi "每 session_start
 * 重建" 规则的高频版。多进程安全由存储层保证（AtomicLockCoordinator
 * 跨进程锁＋原子写＋CAS）。
 *
 * storage root（CC-5）：共享 resolver 四分支（shared/storage-root.ts）——
 * PATH_MEMORY_ROOT → PI_CODING_AGENT_DIR → 既有 Pi store → ~/.path-memory。
 * 全部经 `config-guard.resolveStorageRoot` 归一化，项目配置零参与；记忆
 * 绝不放 `$CLAUDE_CONFIG_DIR`（否则同目录在两宿主分裂成两个 Agent）。
 */
import { resolveSharedStorageRoot } from "../shared/storage-root.js";
import type {
  SharedStorageRootDecision,
  SharedStorageRootProbe,
  SharedStorageRootSource,
} from "../shared/storage-root.js";
import { WorkspaceMemoryRuntime } from "../shared/runtime.js";
import type { RuntimeAccess } from "../shared/runtime.js";
import { CcConfirmation, CcHostContext, CcStatus } from "./cc-ports.js";

export type CcStorageRootSource = SharedStorageRootSource;

export type CcStorageRootDecision = SharedStorageRootDecision;

/** CC 侧存储根＝共享 resolver 原样委托（决策分支透传给 doctor）。 */
export function resolveCcStorageRoot(
  env: NodeJS.ProcessEnv = process.env,
  probe: SharedStorageRootProbe = {},
): CcStorageRootDecision {
  return resolveSharedStorageRoot(env, probe);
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
  // currentRevisions 惰性引用 runtime（confirm 只在执行中调用，届时已装配）：
  // token 的 pin 与执行时刻 revision 比对，漂移即拒绝（TOCTOU 闭合）。
  let assembled: WorkspaceMemoryRuntime | null = null;
  const confirmation = new CcConfirmation({
    storageRoot: rootDecision.storageRoot,
    toolInput: spec.gateToolInput ?? null,
    ...(spec.clock ? { now: spec.clock } : {}),
    currentRevisions: () => {
      if (assembled === null) return { master: null, workspace: null };
      const revisions = assembled.currentRevisions();
      return { master: revisions.master ?? null, workspace: revisions.workspace ?? null };
    },
  });
  const runtime = WorkspaceMemoryRuntime.create({
    storageRoot: rootDecision.storageRoot,
    cwd: spec.cwd,
    host,
    confirmation,
    ...(spec.clock ? { clock: spec.clock } : {}),
    access: spec.access ?? "full",
  });
  assembled = runtime;
  return {
    runtime,
    storageRoot: rootDecision.storageRoot,
    storageSource: rootDecision.source,
    host,
    status,
    confirmation,
  };
}
