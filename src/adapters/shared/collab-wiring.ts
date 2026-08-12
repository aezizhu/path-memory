/**
 * 协作面装配（Phase 7；CC-1 提升为 host-neutral shared 层）：从当前
 * runtime 构造 HandoffStore／HandoffBroker 与创建服务依赖。无状态
 * （fs 即真相源），每次调用即时构造。
 *
 * 宿主耦合点全部参数化：
 * - executor 必传（Pi shim 缺省 PiAgentExecutor，CC 传 CcAgentExecutor）；
 * - boundaryForTarget 的 agentDir 由调用方提供（Pi shim 取
 *   process.env.PI_CODING_AGENT_DIR）。
 */
import fs from "node:fs";
import os from "node:os";
import { HandoffStore } from "../../collaboration/handoff-store.js";
import { HandoffBroker } from "../../collaboration/broker.js";
import { loadCollaborationConfig } from "../../collaboration/collab-config.js";
import type { CollaborationConfig } from "../../collaboration/collab-config.js";
import { buildBoundary } from "../../collaboration/data-boundary.js";
import type { HandoffBoundary } from "../../collaboration/data-boundary.js";
import type { AgentExecutorPort } from "../../core/ports/agent-executor-port.js";
import type { WorkspaceId } from "../../core/domain/ids.js";
import type { PublicAgentProfile } from "../../core/domain/workspace-identity.js";
import { asWorkspaceId } from "../../core/domain/ids.js";
import { toPublicAgentProfile } from "../../core/domain/workspace-identity.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";

export interface CollabHandles {
  readonly config: CollaborationConfig;
  readonly store: HandoffStore;
  readonly broker: HandoffBroker;
}

/** executor 必传（§10.3 形态由宿主 shim 决定；shared 层零宿主依赖）。 */
export function buildCollab(
  runtime: WorkspaceMemoryRuntime,
  executor: AgentExecutorPort,
): CollabHandles {
  const config = loadCollaborationConfig(runtime.storageRoot);
  const store = new HandoffStore(runtime.storageRoot, { config });
  const broker = new HandoffBroker({
    storageRoot: runtime.storageRoot,
    store,
    config,
    executor,
    loadRegistry: () => {
      if (!runtime.registry) throw new Error("registry unavailable（memory degraded）");
      return runtime.registry.load();
    },
    resolverEnv: runtime.registry
      ? runtime.registry.env
      : {
          canonicalize: (p: string) => p,
          homedir: () => os.homedir(),
          pathExists: (p: string) => fs.existsSync(p),
          fsIdentityOf: () => null,
          gitRootOf: () => null,
          gitRemoteHashOf: () => null,
        },
  });
  return { config, store, broker };
}

/**
 * 公开 Agent profile（§10.1／FR-12：public-agents.json 投影为唯一权威
 * 定义）。投影缺失／损坏时从 workspaces.json 现算（真相源，§6.3）。
 */
export function listPublicAgents(runtime: WorkspaceMemoryRuntime): PublicAgentProfile[] {
  if (!runtime.registry) return [];
  const projection = runtime.registry.loadPublicAgents();
  if (projection && Array.isArray(projection.agents)) {
    return [...projection.agents];
  }
  const doc = runtime.registry.load();
  return Object.entries(doc.workspaces)
    .map(([id, identity]) => toPublicAgentProfile(id, identity))
    .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
}

/** `to` 解析：workspace UUID 或唯一 agentName／displayName。 */
export function resolveTargetWorkspace(
  runtime: WorkspaceMemoryRuntime,
  to: string,
): { ok: true; workspaceId: WorkspaceId } | { ok: false; error: string } {
  const direct = asWorkspaceId(to);
  const agents = listPublicAgents(runtime);
  if (direct) {
    if (!agents.some((a) => a.workspaceId === direct)) {
      return { ok: false, error: `目标 workspace 未注册：${to}` };
    }
    return { ok: true, workspaceId: direct };
  }
  const matches = agents.filter((a) => a.agentName === to || a.displayName === to);
  if (matches.length === 0) return { ok: false, error: `找不到公开 Agent：${to}` };
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Agent 名称不唯一（${matches.length} 个命中），请改用 workspace UUID：${matches
        .map((m) => m.workspaceId)
        .join(", ")}`,
    };
  }
  const workspaceId = asWorkspaceId(matches[0]!.workspaceId);
  if (!workspaceId) return { ok: false, error: `公开投影中的 workspaceId 非法：${matches[0]!.workspaceId}` };
  return { ok: true, workspaceId };
}

/**
 * 创建校验用边界（reference realpath 校验的目标 root 来自 Registry）。
 * agentDir 由宿主提供（Pi＝PI_CODING_AGENT_DIR；CC 侧同线协议）。
 */
export function boundaryForTarget(
  runtime: WorkspaceMemoryRuntime,
  toWorkspaceId: WorkspaceId,
  agentDir: string | undefined,
): HandoffBoundary | null {
  if (!runtime.registry) return null;
  const entry = runtime.registry.load().workspaces[toWorkspaceId];
  if (!entry) return null;
  return buildBoundary({
    storageRoot: runtime.storageRoot,
    targetWorkspaceRoot: entry.canonicalPath,
    targetWorkspaceId: toWorkspaceId,
    agentDir,
  });
}
