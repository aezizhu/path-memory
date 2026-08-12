/**
 * PreToolUse 高危门控预览（CC adapter 计划 §Confirmation gate-token 握手）。
 *
 * 对高危集合（write master/overwrite、promote、forget、restore、export、
 * rebind、accept）在**只读 runtime**上预计算与 governance 执行中完全同款
 * 的确认体（title＋detail＋diff，text-diff.ts 同源）——PreToolUse ask 的
 * reason 必须与 Pi ConfirmationPort 呈现给用户的内容逐字一致，用户在
 * 权限弹窗里看到的就是执行中将被 token 批准的那次确认。
 *
 * 判定三态：
 * - not-gated：本次调用在执行中不会走到 ConfirmationPort（读取／列表分支、
 *   模型自主 proposal-only 路径、参数缺失将被 invalid-params 拒绝等）——
 *   hook 不表态，CC 按默认权限流处理；
 * - ask：预计算确认体＋签发 token（hook 层完成）；
 * - deny：执行中注定被 governance denied 且能提前给出明确原因
 *   （目前仅 export 目标路径违反 path-guard）。
 *
 * 本模块绝不写任何状态（read-only runtime 契约）。
 */
import { MASTER_FILES } from "../../core/domain/master-memory.js";
import type { MasterFileName } from "../../core/domain/master-memory.js";
import { MASTER_SCOPE_ID } from "../../core/domain/ids.js";
import type { WorkspaceId } from "../../core/domain/ids.js";
import type { ConfirmableAction } from "../../core/ports/confirmation-port.js";
import { diffLines } from "../../core/services/text-diff.js";
import { planRebind, rebindConfirmationRequest } from "../../core/services/resolver-rebind.js";
import { forbiddenWorkspaceRootReason, resolveWorkspaceMatch } from "../../core/services/resolver.js";
import { createFsResolverEnv } from "../../storage/registry/resolver-env.js";
import { assertOutsideRoots } from "../../storage/path-guard.js";
import { loadCollaborationConfig } from "../../collaboration/collab-config.js";
import { HandoffStore } from "../../collaboration/handoff-store.js";
import { WRITE_TOOL_NAMES } from "../../collaboration/handoff-protocol.js";
import { promptRequestsPersistence } from "../shared/runtime.js";
import type { WorkspaceMemoryRuntime } from "../shared/runtime.js";

/** 高危候选动作（cheap 预筛；write 是否真正门控由 preview 精判）。 */
export const HIGH_RISK_CANDIDATE_ACTIONS: ReadonlySet<string> = new Set([
  "write",
  "promote",
  "forget",
  "restore",
  "export",
  "rebind",
  "accept",
]);

/**
 * 预览所依据的层与其当时 revision——固化进 gate token，消费侧比对当前
 * revision：不一致＝用户批准后该层又被并发写入（另一 CC 会话或 Pi 侧），
 * 已批准的 diff 不再描述将要发生的变更 → 拒绝并要求重新确认。
 *
 * 这是 TOCTOU 的真正闭合点：治理层 CAS 用的 baseRevision 是可选参数，
 * 缺省时在执行时刻取当前值，CAS 会平凡通过——覆盖类写入因此可能静默
 * 抹掉审批者从未见过的中间写入。
 */
export interface GatePin {
  readonly layer: "master" | "workspace";
  readonly revision: number;
}

export type GatePreview =
  | { readonly kind: "not-gated" }
  | {
      readonly kind: "ask";
      readonly action: ConfirmableAction;
      readonly title: string;
      readonly detail: string;
      readonly diff: string | null;
      /** null＝不改动记忆层内容（export／rebind／accept），无漂移语义。 */
      readonly pin: GatePin | null;
    }
  | { readonly kind: "deny"; readonly reason: string };

const NOT_GATED: GatePreview = { kind: "not-gated" };

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isMasterFile(file: string): file is MasterFileName {
  return (MASTER_FILES as readonly string[]).includes(file);
}

function isWorkspaceWritable(file: string): file is "MEMORY.md" | "DECISIONS.md" {
  return file === "MEMORY.md" || file === "DECISIONS.md";
}

type Layers = ReturnType<WorkspaceMemoryRuntime["loadLayers"]>;

function masterContent(layers: Layers, file: MasterFileName): string | null {
  if (!layers.master) return null;
  const map = {
    "BASE_IDENTITY.md": layers.master.baseIdentity,
    "USER.md": layers.master.user,
    "PRINCIPLES.md": layers.master.principles,
    "MEMORY.md": layers.master.memory,
  } as const;
  return map[file].content;
}

function workspaceContent(layers: Layers, file: "MEMORY.md" | "DECISIONS.md"): string | null {
  if (!layers.workspace) return null;
  return file === "MEMORY.md" ? layers.workspace.memory.content : layers.workspace.decisions.content;
}

/**
 * 高危动作预览主入口。toolInput 是 hook stdin 的原始 tool_input（未经
 * schema 校验——各字段防御性取值，缺失／非法一律 not-gated：执行中会以
 * invalid-params 结构化拒绝，不会走到 ConfirmationPort）。
 */
export function previewHighRiskAction(
  runtime: WorkspaceMemoryRuntime,
  toolInput: Record<string, unknown>,
  lastUserPrompt: string,
): GatePreview {
  const action = str(toolInput.action);
  if (action === null || !HIGH_RISK_CANDIDATE_ACTIONS.has(action)) return NOT_GATED;
  if (!runtime.available) return NOT_GATED;

  try {
    switch (action) {
      case "write":
        return previewWrite(runtime, toolInput, lastUserPrompt);
      case "promote":
        return previewPromote(runtime, toolInput);
      case "forget":
        return previewForget(runtime, toolInput);
      case "restore":
        return previewRestore(runtime, toolInput);
      case "export":
        return previewExport(runtime, toolInput);
      case "rebind":
        return previewRebind(runtime, toolInput);
      case "accept":
        return previewAccept(runtime, toolInput);
      default:
        return NOT_GATED;
    }
  } catch (error) {
    // 预览异常＝无法证明该调用安全豁免——由调用方（hook）fail closed。
    throw new Error(`gate preview failed for action '${action}': ${String(error)}`);
  }
}

/**
 * write：镜像 governance 政策路径——仅当会走 requires-confirmation 时门控：
 * - intent 判定与执行侧同源（promptRequestsPersistence(lastUserPrompt)）；
 *   模型自主 → proposal-only，不确认、不门控；
 * - layer=master（explicit）→ write-master 确认；
 * - layer=workspace 且 mutation=overwrite（explicit）→ overwrite 确认；
 * - workspace append／daily → allow，不门控。
 */
function previewWrite(
  runtime: WorkspaceMemoryRuntime,
  input: Record<string, unknown>,
  lastUserPrompt: string,
): GatePreview {
  const layer = str(input.layer);
  const file = str(input.file);
  const content = str(input.content);
  const reason = str(input.reason);
  if (layer === null || layer === "daily" || content === null || reason === null || file === null) {
    return NOT_GATED;
  }
  if (!promptRequestsPersistence(lastUserPrompt)) return NOT_GATED;
  const mutation = input.mutation === "overwrite" ? "overwrite" : "append";
  const layers = runtime.loadLayers();
  const revisions = runtime.currentRevisions();

  let confirmable: ConfirmableAction;
  let targetLabel: string;
  let current: string | null;
  let baseRevision: number;
  let pin: GatePin;
  if (layer === "master") {
    if (!isMasterFile(file)) return NOT_GATED;
    confirmable = "write-master";
    targetLabel = `master/${file}`;
    current = masterContent(layers, file);
    baseRevision = typeof input.baseRevision === "number" ? input.baseRevision : (revisions.master ?? 0);
    pin = { layer: "master", revision: revisions.master ?? 0 };
  } else if (layer === "workspace") {
    if (mutation === "append") return NOT_GATED;
    if (!isWorkspaceWritable(file)) return NOT_GATED;
    const workspaceId = runtime.workspaceId;
    if (workspaceId === null) return NOT_GATED;
    confirmable = "overwrite";
    targetLabel = `workspace:${workspaceId}/${file}`;
    current = workspaceContent(layers, file);
    baseRevision = typeof input.baseRevision === "number" ? input.baseRevision : (revisions.workspace ?? 0);
    pin = { layer: "workspace", revision: revisions.workspace ?? 0 };
  } else {
    return NOT_GATED;
  }

  // append 的完整新内容合成与工具执行面逐字同源（memory-actions write）。
  let newContent = content;
  if (mutation === "append") {
    if (current === null) return NOT_GATED; // 执行中以 degraded 拒绝，不走确认。
    const separator = current.length === 0 || current.endsWith("\n") ? "" : "\n";
    newContent = `${current}${separator}${content}${content.endsWith("\n") ? "" : "\n"}`;
  }

  return {
    kind: "ask",
    action: confirmable,
    // governance.confirmOrFail 逐字：title＝`${action}: ${targetLabel}`。
    title: `${confirmable}: ${targetLabel}`,
    detail: `原因：${reason}\n变更形态：${mutation}\nbase revision：${baseRevision}`,
    diff: current === null ? null : diffLines(current, newContent),
    pin,
  };
}

/** promote：仅带 proposalId 的应用分支门控（无 id＝只读列表，不确认）。 */
function previewPromote(runtime: WorkspaceMemoryRuntime, input: Record<string, unknown>): GatePreview {
  const proposalId = str(input.proposalId);
  // master-only（no-workspace）会话：master 目标 proposal 锚定 MASTER_SCOPE_ID
  //（执行面 memory-actions promote 同锚，§6.6.1）。
  const workspaceId =
    runtime.workspaceId ?? (runtime.noWorkspace !== null ? MASTER_SCOPE_ID : null);
  if (proposalId === null || workspaceId === null || !runtime.proposalStore) return NOT_GATED;
  const proposal = runtime.proposalStore.load(workspaceId as never, proposalId);
  if (!proposal || proposal.status !== "pending") return NOT_GATED;
  if (proposal.kind !== "promote" && proposal.kind !== "write" && proposal.kind !== "forget-master") {
    return NOT_GATED;
  }
  const layers = runtime.loadLayers();
  const current =
    proposal.change.targetLayer === "master"
      ? isMasterFile(proposal.change.targetFile)
        ? masterContent(layers, proposal.change.targetFile)
        : null
      : isWorkspaceWritable(proposal.change.targetFile)
        ? workspaceContent(layers, proposal.change.targetFile)
        : null;
  if (current === null) return NOT_GATED; // 执行中 errored（diff 源缺失），不走确认。
  const action: ConfirmableAction =
    proposal.kind === "forget-master" ? "delete" : proposal.kind === "promote" ? "promote" : "overwrite";
  return {
    kind: "ask",
    action,
    // governance.applyProposal 逐字。
    title: `${proposal.kind}: ${proposal.title}`,
    detail:
      `目标：${proposal.change.targetLayer}/${proposal.change.targetFile}\n` +
      `来源：${proposal.source}（confidence ${proposal.confidence}, evidence ${proposal.evidenceStatus}）\n` +
      `原因：${proposal.reason}`,
    diff: diffLines(current, proposal.change.proposedContent),
    pin:
      proposal.change.targetLayer === "master"
        ? { layer: "master", revision: runtime.currentRevisions().master ?? 0 }
        : { layer: "workspace", revision: runtime.currentRevisions().workspace ?? 0 },
  };
}

/**
 * forget：
 * - workspace → governance.write(mutation=delete) 的 forget-workspace 确认体；
 * - master → 执行中仅生成待确认 proposal（AC-21，不调 ConfirmationPort），
 *   但 forget 属计划高危集合：ask 预览未来 applyProposal 的确认体（同款
 *   diff），非交互按计划 deny（保守方向；Pi 非交互此路仍可落 proposal，
 *   CC 面要求交互批准后才创建删除提案）。
 */
function previewForget(runtime: WorkspaceMemoryRuntime, input: Record<string, unknown>): GatePreview {
  const layer = str(input.layer);
  const file = str(input.file);
  const content = str(input.content);
  const reason = str(input.reason);
  if (layer === null || file === null || content === null || reason === null) return NOT_GATED;
  const layers = runtime.loadLayers();
  const revisions = runtime.currentRevisions();

  // master 分支免除 workspace 绑定（master-only 会话仍可发起 forget(master)
  // 提案，锚定 MASTER_SCOPE_ID——与执行面 memory-actions/governance 同源）。
  if (layer === "master") {
    if (!isMasterFile(file)) return NOT_GATED;
    const current = masterContent(layers, file);
    if (current === null) return NOT_GATED;
    return {
      kind: "ask",
      action: "delete",
      // 未来 applyProposal(kind=forget-master) 的确认体（buildProposal 的
      // title＝`forget(master): ${file}`、source=user、confidence 1）。
      title: `forget-master: forget(master): ${file}`,
      detail:
        `目标：master/${file}\n` +
        `来源：user（confidence 1, evidence user-asserted）\n` +
        `原因：${reason}`,
      diff: diffLines(current, content),
      pin: { layer: "master", revision: revisions.master ?? 0 },
    };
  }
  if (layer !== "workspace" || !isWorkspaceWritable(file)) return NOT_GATED;
  const workspaceId = runtime.workspaceId;
  if (workspaceId === null) return NOT_GATED; // 执行中 unbound 拒绝，不走确认。
  const current = workspaceContent(layers, file);
  const baseRevision =
    typeof input.baseRevision === "number" ? input.baseRevision : (revisions.workspace ?? 0);
  return {
    kind: "ask",
    action: "forget-workspace",
    // governance.confirmOrFail 逐字（policy action=forget-workspace）。
    title: `forget-workspace: workspace:${workspaceId}/${file}`,
    detail: `原因：${reason}\n变更形态：delete\nbase revision：${baseRevision}`,
    diff: current === null ? null : diffLines(current, content),
    pin: { layer: "workspace", revision: revisions.workspace ?? 0 },
  };
}

/** restore：仅带 backupId 的恢复分支门控（无 id＝只读列表，不确认）。 */
function previewRestore(runtime: WorkspaceMemoryRuntime, input: Record<string, unknown>): GatePreview {
  const backupId = str(input.backupId);
  const reason = str(input.reason);
  if (backupId === null || reason === null || !runtime.workspaceStore) return NOT_GATED;
  const backup = runtime.workspaceStore.backups.read(backupId);
  if (!backup) return NOT_GATED; // 执行中 denied(not found)，不走确认。
  // hash 失配在执行中以 errored 拒绝（refusing to restore corrupt backup）。
  let current: string | null = null;
  try {
    if (backup.layer === "master") {
      current = isMasterFile(backup.fileName) ? masterContent(runtime.loadLayers(), backup.fileName) : null;
    } else if (backup.workspaceId !== null && isWorkspaceWritable(backup.fileName)) {
      const load = runtime.workspaceStore.load(backup.workspaceId as WorkspaceId);
      current = load.ok
        ? backup.fileName === "MEMORY.md"
          ? load.value.memory.content
          : load.value.decisions.content
        : null;
    }
  } catch {
    current = null;
  }
  return {
    kind: "ask",
    action: "restore",
    // governance.restore 逐字。
    title: `restore ${backup.layer}/${backup.fileName} from ${backup.backupId}`,
    detail:
      `备份创建于 ${backup.createdAt}（kind=${backup.kind}, 原 revision ${backup.revision}）\n` +
      `原因：${reason}`,
    diff: current === null ? null : diffLines(current, backup.content),
    pin:
      backup.layer === "master"
        ? { layer: "master", revision: runtime.currentRevisions().master ?? 0 }
        : { layer: "workspace", revision: runtime.currentRevisions().workspace ?? 0 },
  };
}

/** export：canonicalize＋path-guard 与 governance 同源；违规提前 deny。 */
function previewExport(runtime: WorkspaceMemoryRuntime, input: Record<string, unknown>): GatePreview {
  const targetPath = str(input.targetPath);
  const reason = str(input.reason);
  if (targetPath === null || reason === null) return NOT_GATED;

  let canonicalTarget: string;
  try {
    const forbidden: Array<{ root: string; label: string }> = [
      { root: runtime.storageRoot, label: "central storage root" },
    ];
    if (runtime.registry) {
      const doc = runtime.registry.load();
      for (const [id, entry] of Object.entries(doc.workspaces)) {
        // 与 governance.exportMemory 同源：禁止根条目（历史误注册家目录等）
        // 不作为 export 禁写根——否则 stale 条目拒绝 home 下一切导出。
        if (forbiddenWorkspaceRootReason(entry.canonicalPath, runtime.registry.env)) continue;
        forbidden.push({ root: entry.canonicalPath, label: `workspace ${id}` });
      }
    }
    canonicalTarget = assertOutsideRoots(targetPath, forbidden);
  } catch (error) {
    // governance.exportMemory 对同一违规 denied(String(error))——提前给出。
    return { kind: "deny", reason: String(error) };
  }

  // 内容解析与工具执行面同源（memory-actions export）。
  const layer = str(input.layer);
  const file = str(input.file);
  let content: string;
  if (layer !== null && file !== null) {
    const layers = runtime.loadLayers();
    if (layer === "master" && layers.master && isMasterFile(file)) {
      content = masterContent(layers, file) ?? "";
    } else if (layer === "workspace" && layers.workspace) {
      content =
        file === "IDENTITY.md"
          ? layers.workspace.identity.content
          : file === "DECISIONS.md"
            ? layers.workspace.decisions.content
            : layers.workspace.memory.content;
    } else {
      return NOT_GATED; // 执行中 degraded 拒绝，不走确认。
    }
  } else {
    content = runtime.overlayForTurn("", { isSessionStart: false }).compose.corePrefixText;
  }

  return {
    kind: "ask",
    action: "export",
    // governance.exportMemory 逐字。
    title: `export memory to ${canonicalTarget}`,
    detail: `目标（canonical）：${canonicalTarget}\n原因：${reason}\n字节数：${Buffer.byteLength(content)}`,
    diff: null,
    // export 只读记忆写外部文件，不改动任何记忆层内容 → 无漂移语义。
    pin: null,
  };
}

/**
 * rebind：planRebind dry-run（零写入）→ rebindConfirmationRequest 逐字。
 * read-only runtime 对 fs-identity 命中解析为 null（readOnlyResolve 特性），
 * 此处以纯函数 resolveWorkspaceMatch 补齐同卷移动场景的预览。
 */
function previewRebind(runtime: WorkspaceMemoryRuntime, input: Record<string, unknown>): GatePreview {
  if (!runtime.registry) return NOT_GATED;
  let workspaceId = runtime.resolved?.workspaceId ?? null;
  let defaultPath = runtime.resolved?.rootPath ?? null;
  if (workspaceId === null) {
    const match = resolveWorkspaceMatch(runtime.cwd, runtime.registry.load(), createFsResolverEnv());
    if (match.kind !== "fs-identity") return NOT_GATED; // 执行中 unavailable，不走确认。
    workspaceId = match.workspaceId;
    defaultPath = match.rootPath;
  }
  const newPath = str(input.newPath)?.trim() || defaultPath;
  if (!newPath) return NOT_GATED;
  const plan = planRebind(runtime.registry.load(), workspaceId, newPath, createFsResolverEnv());
  if (!plan.ok) return NOT_GATED; // 执行中以 plan.reason 结构化拒绝，不走确认。
  const request = rebindConfirmationRequest(plan.plan);
  // rebind 只改 Registry 路径绑定，不改动记忆层内容 → 无漂移语义。
  return {
    kind: "ask",
    action: "rebind",
    title: request.title,
    detail: request.detail,
    diff: request.diff,
    pin: null,
  };
}

/**
 * accept：broker.accept 的 accept-handoff 确认体逐字；envelope 请求了写
 * 工具且尚无 writeGrant 时，附注 grant-handoff-write 段——CC 单弹窗替代
 * Pi 的逐工具确认（计划已标注），批准本次调用即一并授予。
 */
function previewAccept(runtime: WorkspaceMemoryRuntime, input: Record<string, unknown>): GatePreview {
  const handoffId = str(input.handoffId);
  if (handoffId === null || runtime.workspaceId === null) return NOT_GATED;
  const config = loadCollaborationConfig(runtime.storageRoot);
  const store = new HandoffStore(runtime.storageRoot, { config });
  const envelope = store.tryRead(handoffId);
  // 非 pending：broker.accept 不发确认即返回（status 不是 pending）。
  if (!envelope || envelope.status !== "pending") return NOT_GATED;

  // broker.accept 逐字。
  let detail = [
    `from: ${envelope.fromWorkspaceId}`,
    `to: ${envelope.toWorkspaceId}`,
    `task: ${envelope.task.slice(0, 400)}`,
    `allowedTools: ${envelope.allowedTools.join(", ")}`,
    `successCriteria: ${envelope.successCriteria.length} 条`,
  ].join("\n");

  const requestedWriteTools =
    envelope.writeGrant === null
      ? envelope.allowedTools.filter((tool) => WRITE_TOOL_NAMES.includes(tool))
      : [];
  if (requestedWriteTools.length > 0) {
    detail +=
      `\n\n── 附带写工具授权（§10.3，批准本次调用即一并授予一次性 writeGrant） ──\n` +
      requestedWriteTools
        .map(
          (tool) =>
            `授予写工具：${tool}\nhandoff ${handoffId} → workspace ${envelope.toWorkspaceId}\n` +
            `授予后目标 Agent 可在其项目内使用 ${tool}（Master 始终不可写）`,
        )
        .join("\n");
  }

  return {
    kind: "ask",
    action: "accept-handoff",
    title: `执行 handoff：${envelope.handoffId.slice(0, 8)} → ${envelope.toWorkspaceId.slice(0, 8)}`,
    detail,
    diff: null,
    // accept 改的是 handoff envelope 状态机，不直接改记忆层 → 无漂移语义。
    pin: null,
  };
}
