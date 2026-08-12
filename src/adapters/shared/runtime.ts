/**
 * Workspace Memory Runtime（03-完整开发计划 Phase 6 工作项 1–3／7，
 * 02-架构方案 §7.1／§12／§16；CC-1 提升为 host-neutral shared 层）。
 *
 * 每次 session_start（startup／reload／new／resume／fork）都重建一个全新
 * runtime——绝不沿用旧 extension instance 的缓存（§7.1）。构建过程绝不
 * 抛出：任何失败落为 `available=false`／degraded，宿主继续作为普通 coding
 * agent 运行，footer／doctor 明确 memory unavailable（§16）。
 *
 * 锁模式执法（§9.1 单一锁权威）：
 * - config.lockMode="sqlite" 而本进程 SQLite 不可用 → fail closed：
 *   拒绝一切写操作、报 degraded，绝不降级为其他锁机制；
 * - config.lockMode="dir" → 本实现不提供 mkdir 锁，同样 fail closed
 *  （诚实报"unsupported"，绝不静默改用 SQLite 锁）。
 *
 * 访问级别（CC adapter 高频只读路径用）：
 * - access="full"（默认）＝session_start 语义：注册＋投影修复＋proposal 过期；
 * - access="read-only"＝绝不写状态：跳过 resolveAndRegister／
 *   repairProjections／proposal 过期与锁探测，用 readOnlyResolve() 纯函数
 *   匹配（statusline 与 PreToolUse 高频路径绝不写状态）。
 */
import fs from "node:fs";
import { AtomicLockCoordinator } from "../../storage/locks/atomic-lock-coordinator.js";
import { RegistryStore } from "../../storage/registry/registry-store.js";
import type { NoWorkspaceResolution } from "../../storage/registry/registry-store.js";
import { createFsResolverEnv } from "../../storage/registry/resolver-env.js";
import { readWorkspaceMeta } from "../../storage/registry/identity-projection.js";
import { registryLayout } from "../../storage/registry/registry-paths.js";
import { ProposalStore } from "../../storage/markdown/proposal-store.js";
import { MasterStore } from "../../core/services/master-store.js";
import { detectOnboardingNeed } from "../../core/services/onboarding.js";
import { WorkspaceStore } from "../../core/services/workspace-store.js";
import { GovernanceService } from "../../core/services/governance.js";
import { resolveWorkspaceMatch } from "../../core/services/resolver.js";
import {
  composeContext,
  renderTurnText,
  shouldRefreshCore,
  takeCoreSnapshot,
} from "../../core/services/composer.js";
import type { ComposeInput, ComposeResult } from "../../core/services/composer.js";
import { retrieveRelevant } from "../../core/services/retrieval.js";
import type { ResolvedWorkspace } from "../../core/domain/registry-types.js";
import type { CoreContextSnapshot, RetrievedMemoryItem } from "../../core/domain/memory-types.js";
import { MASTER_SCOPE_ID } from "../../core/domain/ids.js";
import type { Revision, WorkspaceId } from "../../core/domain/ids.js";
import type { MasterMemory } from "../../core/domain/master-memory.js";
import type { WorkspaceMemory } from "../../core/domain/workspace-memory.js";
import type { ConfirmationPort, HostContextPort, StatusSnapshot } from "../../core/ports/index.js";
import { modeSupportsConfirmation } from "../../core/ports/index.js";
import { loadCentralConfig } from "./central-config.js";
import type { CentralConfigLoad } from "./central-config.js";

/** runtime 访问级别（"read-only"＝构建与使用全程绝不写任何状态）。 */
export type RuntimeAccess = "full" | "read-only";

export interface RuntimeOptions {
  readonly storageRoot: string;
  readonly cwd: string;
  readonly host: HostContextPort;
  readonly confirmation: ConfirmationPort;
  readonly clock?: () => number;
  /** 缺省 "full"（Pi session_start 语义）；CC statusline／PreToolUse 传 "read-only"。 */
  readonly access?: RuntimeAccess;
}

/** 层快照（每次按需重读，Markdown 是唯一真相源）。 */
interface LayerSnapshots {
  readonly master: MasterMemory | null;
  readonly masterError: string | null;
  readonly workspace: WorkspaceMemory | null;
  readonly workspaceError: string | null;
}

export class WorkspaceMemoryRuntime {
  readonly storageRoot: string;
  readonly cwd: string;
  readonly host: HostContextPort;
  /** 构造时注入的确认端口（governance 同源；shared 工具面 rebind/accept 用）。 */
  readonly confirmation: ConfirmationPort;
  readonly configLoad: CentralConfigLoad;
  readonly access: RuntimeAccess;

  /** 扩展整体是否可用（false＝memory unavailable，宿主继续运行）。 */
  readonly available: boolean;
  readonly fatalError: string | null;
  /** lockMode=sqlite 下 SQLite 能力探测结果（§9.1 fail closed 依据）。 */
  readonly sqliteAvailable: boolean;
  /** 写路径是否被封锁（锁能力缺失／lockMode 不支持／rebind 待确认／只读）。 */
  readonly writesBlocked: boolean;
  readonly writesBlockedReason: string | null;
  /** resolver 命中 fs-identity：须经 /memory-rebind 确认（§6.2／§12）。 */
  readonly needsRebind: boolean;
  readonly degradedReasons: readonly string[];

  readonly resolved: ResolvedWorkspace | null;
  /**
   * cwd 为禁止根（家目录／文件系统根，§7.1 规则 2）：仅 Master 模式。
   * 非 null 时 resolved 恒 null——无工作区不是 degraded，也不是错误。
   */
  readonly noWorkspace: NoWorkspaceResolution | null;
  readonly registry: RegistryStore | null;
  readonly masterStore: MasterStore | null;
  readonly workspaceStore: WorkspaceStore | null;
  readonly proposalStore: ProposalStore | null;
  readonly governance: GovernanceService | null;

  private coreSnapshot: CoreContextSnapshot | null = null;
  private readonly clock: () => number;
  /** 最近一次 before_agent_start 的用户 prompt（写入意图启发式依据，§6.8）。 */
  lastUserPrompt = "";

  private constructor(init: {
    options: RuntimeOptions;
    configLoad: CentralConfigLoad;
    available: boolean;
    fatalError: string | null;
    sqliteAvailable: boolean;
    writesBlocked: boolean;
    writesBlockedReason: string | null;
    needsRebind: boolean;
    degradedReasons: string[];
    resolved: ResolvedWorkspace | null;
    noWorkspace: NoWorkspaceResolution | null;
    registry: RegistryStore | null;
    masterStore: MasterStore | null;
    workspaceStore: WorkspaceStore | null;
    proposalStore: ProposalStore | null;
    governance: GovernanceService | null;
  }) {
    this.storageRoot = init.options.storageRoot;
    this.cwd = init.options.cwd;
    this.host = init.options.host;
    this.confirmation = init.options.confirmation;
    this.clock = init.options.clock ?? Date.now;
    this.access = init.options.access ?? "full";
    this.configLoad = init.configLoad;
    this.available = init.available;
    this.fatalError = init.fatalError;
    this.sqliteAvailable = init.sqliteAvailable;
    this.writesBlocked = init.writesBlocked;
    this.writesBlockedReason = init.writesBlockedReason;
    this.needsRebind = init.needsRebind;
    this.degradedReasons = init.degradedReasons;
    this.resolved = init.resolved;
    this.noWorkspace = init.noWorkspace;
    this.registry = init.registry;
    this.masterStore = init.masterStore;
    this.workspaceStore = init.workspaceStore;
    this.proposalStore = init.proposalStore;
    this.governance = init.governance;
  }

  /**
   * session_start 入口（§7.1）：resolve → store validation → 状态。
   * 绝不抛出；SQLite 不可用时以只读 resolver 兜底（不注册新 workspace）。
   */
  static create(options: RuntimeOptions): WorkspaceMemoryRuntime {
    const configLoad = loadCentralConfig(options.storageRoot);
    const degraded: string[] = [];
    if (configLoad.state === "corrupt-defaults") {
      degraded.push(configLoad.error ?? "config.json corrupt（defaults in effect）");
    }

    // access="read-only"：绝不写状态——不探锁（探测本身写 locks 库）、
    // 不注册、不修投影、不过期 proposal；纯函数解析＋直读 store。
    // （store 层崩溃自愈仍照常：那是任何读取方共享的锁内 sanctioned
    //   recovery，不属于 session_start 专属写入。）
    if ((options.access ?? "full") === "read-only") {
      try {
        const clock = options.clock ?? Date.now;
        const registry = new RegistryStore(options.storageRoot, { clock });
        const masterStore = new MasterStore(options.storageRoot, { clock });
        const workspaceStore = new WorkspaceStore(options.storageRoot, { clock });
        const proposalStore = new ProposalStore(options.storageRoot, { clock });
        const readOnly = readOnlyResolve(options);
        return new WorkspaceMemoryRuntime({
          options,
          configLoad,
          available: true,
          fatalError: null,
          // 未探测（只读路径不依赖锁能力；写路径已整体封锁）。
          sqliteAvailable: true,
          writesBlocked: true,
          writesBlockedReason:
            'read-only runtime（access="read-only"）：本进程不执行任何写操作',
          needsRebind: false,
          degradedReasons: degraded,
          resolved: readOnly.resolved,
          noWorkspace: readOnly.noWorkspace,
          registry,
          masterStore,
          workspaceStore,
          proposalStore,
          governance: null,
        });
      } catch (error) {
        return new WorkspaceMemoryRuntime({
          options,
          configLoad,
          available: false,
          fatalError: String(error),
          sqliteAvailable: false,
          writesBlocked: true,
          writesBlockedReason: `runtime init failed: ${String(error)}`,
          needsRebind: false,
          degradedReasons: [...degraded, `runtime init failed: ${String(error)}`],
          resolved: null,
          noWorkspace: null,
          registry: null,
          masterStore: null,
          workspaceStore: null,
          proposalStore: null,
          governance: null,
        });
      }
    }

    // §9.1：lockMode="dir" 未实现——诚实 fail closed，绝不私自改用 SQLite 锁。
    if (configLoad.config.lockMode === "dir") {
      const readOnly = readOnlyResolve(options);
      return new WorkspaceMemoryRuntime({
        options,
        configLoad,
        available: true,
        fatalError: null,
        sqliteAvailable: false,
        writesBlocked: true,
        writesBlockedReason:
          'lockMode="dir" 在本进程实现中不受支持：写操作 fail closed（§9.1 单一锁权威，不得改用其他锁机制）',
        needsRebind: false,
        degradedReasons: [...degraded, 'lockMode="dir" unsupported — read-only degraded'],
        resolved: readOnly.resolved,
        noWorkspace: readOnly.noWorkspace,
        registry: null,
        masterStore: null,
        workspaceStore: null,
        proposalStore: null,
        governance: null,
      });
    }

    // SQLite 锁能力探测（lockMode=sqlite；失败 → fail closed 只读）。
    const layout = registryLayout(options.storageRoot);
    let sqliteAvailable = true;
    let sqliteError: string | null = null;
    try {
      const coordinator = AtomicLockCoordinator.shared(layout.locksDbPath);
      const probe = coordinator.tryAcquire("wsm-startup-probe", { staleMs: 5_000 });
      probe?.release();
    } catch (error) {
      sqliteAvailable = false;
      sqliteError = String(error);
    }

    if (!sqliteAvailable) {
      degraded.push(
        `lockMode=sqlite 而本进程 SQLite 不可用：拒绝一切写操作（§9.1 fail closed）——${sqliteError}`,
      );
      const readOnly = readOnlyResolve(options);
      return new WorkspaceMemoryRuntime({
        options,
        configLoad,
        available: true,
        fatalError: null,
        sqliteAvailable: false,
        writesBlocked: true,
        writesBlockedReason: `SQLite 锁库不可用：${sqliteError}`,
        needsRebind: false,
        degradedReasons: degraded,
        resolved: readOnly.resolved,
        noWorkspace: readOnly.noWorkspace,
        registry: null,
        masterStore: null,
        workspaceStore: null,
        proposalStore: null,
        governance: null,
      });
    }

    try {
      const clock = options.clock ?? Date.now;
      const registry = new RegistryStore(options.storageRoot, { clock });
      const masterStore = new MasterStore(options.storageRoot, { clock });
      const workspaceStore = new WorkspaceStore(options.storageRoot, { clock });
      const proposalStore = new ProposalStore(options.storageRoot, { clock });
      const governance = new GovernanceService({
        storageRoot: options.storageRoot,
        host: options.host,
        confirmation: options.confirmation,
        masterStore,
        workspaceStore,
        proposalStore,
        registryStore: registry,
        clock,
      });

      // §6.2 全算法：锁内解析＋注册（新 workspace 收敛为单一 UUID）。
      const outcome = registry.resolveAndRegister(options.cwd);

      // §9.4 第 4 条：每次加载校验投影失配并以 workspace 为权威重放
      //（全局修复，与 cwd 无关——no-workspace 会话同样执行）。
      registry.repairProjections();

      if (outcome.kind === "no-workspace") {
        // 禁止根（§7.1 规则 2）：仅 Master 模式——无工作区 overlay、
        // 无 Agent 人格、零注册；不是 degraded（available 语义不受污染），
        // 写路径开放仅指 Master（工作区级动作因 resolved=null 被拒；
        // master 目标 proposal 锚定 MASTER_SCOPE_ID，见 governance/memory-actions）。
        return new WorkspaceMemoryRuntime({
          options,
          configLoad,
          available: true,
          fatalError: null,
          sqliteAvailable: true,
          writesBlocked: false,
          writesBlockedReason: null,
          needsRebind: false,
          degradedReasons: degraded,
          resolved: null,
          noWorkspace: outcome,
          registry,
          masterStore,
          workspaceStore,
          proposalStore,
          governance,
        });
      }
      const resolved = outcome;

      // §13：pending proposal TTL 过期清理（quarantine＋审计）。
      if (!resolved.needsRebindConfirmation) {
        proposalStore.expire(resolved.workspaceId, configLoad.config.proposals.ttlDays);
      }

      let needsRebind = false;
      let writesBlocked = false;
      let writesBlockedReason: string | null = null;
      if (resolved.needsRebindConfirmation) {
        // §12：rebind 未确认前不加载工作区 overlay、不接受工作区写入；
        // 非交互模式没有确认路径——中止并返回明确错误，绝不静默新建。
        needsRebind = true;
        writesBlocked = true;
        writesBlockedReason = modeSupportsConfirmation(options.host.mode)
          ? `workspace ${resolved.workspaceId} 命中同卷移动（fs-identity）：请运行 /memory-rebind 确认新路径 ${resolved.rootPath}`
          : `workspace ${resolved.workspaceId} 需要 rebind 确认，而当前模式（${options.host.mode}）无交互 UI——绑定中止（fail closed，不静默新建 workspace）`;
        degraded.push(writesBlockedReason);
      }

      return new WorkspaceMemoryRuntime({
        options,
        configLoad,
        available: true,
        fatalError: null,
        sqliteAvailable: true,
        writesBlocked,
        writesBlockedReason,
        needsRebind,
        degradedReasons: degraded,
        resolved,
        noWorkspace: null,
        registry,
        masterStore,
        workspaceStore,
        proposalStore,
        governance,
      });
    } catch (error) {
      // 扩展异常：宿主继续运行，footer／doctor 明确 memory unavailable（§16）。
      return new WorkspaceMemoryRuntime({
        options,
        configLoad,
        available: false,
        fatalError: String(error),
        sqliteAvailable,
        writesBlocked: true,
        writesBlockedReason: `runtime init failed: ${String(error)}`,
        needsRebind: false,
        degradedReasons: [...degraded, `runtime init failed: ${String(error)}`],
        resolved: null,
        noWorkspace: null,
        registry: null,
        masterStore: null,
        workspaceStore: null,
        proposalStore: null,
        governance: null,
      });
    }
  }

  get workspaceId(): WorkspaceId | null {
    return this.resolved?.workspaceId ?? null;
  }

  /** 当前层快照（每次重读磁盘；读取失败显式 degraded，不折叠为空记忆）。 */
  loadLayers(): LayerSnapshots {
    let master: MasterMemory | null = null;
    let masterError: string | null = null;
    if (this.masterStore) {
      try {
        const result = this.masterStore.load();
        if (result.ok) master = result.value;
        else masterError = result.error;
      } catch (error) {
        masterError = String(error);
      }
    } else {
      masterError = this.writesBlockedReason ?? this.fatalError ?? "memory unavailable";
    }

    let workspace: WorkspaceMemory | null = null;
    let workspaceError: string | null = null;
    if (this.needsRebind) {
      workspaceError = this.writesBlockedReason ?? "rebind confirmation required";
    } else if (this.noWorkspace) {
      // 禁止根 master-only：无工作区不是读取失败——两者皆 null，
      // 绝不落入 "memory unavailable" 错误串（composer 渲染 Workspace: NONE）。
    } else if (this.access === "read-only" && this.workspaceStore && this.resolved) {
      // 只读路径直读 store：跳过 governance.loadWorkspace 的投影重放联动
      // （repairProjections 属 session_start 专属写入，read-only 绝不执行）。
      try {
        const result = this.workspaceStore.load(this.resolved.workspaceId);
        if (result.ok) workspace = result.value;
        else workspaceError = result.error;
      } catch (error) {
        workspaceError = String(error);
      }
    } else if (this.governance && this.resolved) {
      try {
        const result = this.governance.loadWorkspace(this.resolved.workspaceId);
        if (result.ok) workspace = result.value;
        else workspaceError = result.error;
      } catch (error) {
        workspaceError = String(error);
      }
    } else {
      workspaceError = this.fatalError ?? this.writesBlockedReason ?? "memory unavailable";
    }
    return { master, masterError, workspace, workspaceError };
  }

  private composeInput(layers: LayerSnapshots, retrieved: readonly RetrievedMemoryItem[]): ComposeInput {
    // 无 workspace 时以 master 作用域哨兵占位（与 proposal 锚点同一保留 ID）。
    const workspaceId = this.resolved?.workspaceId ?? MASTER_SCOPE_ID;
    return {
      workspaceId,
      master: layers.master,
      masterError: layers.masterError,
      workspace: layers.workspace,
      workspaceError: layers.workspaceError,
      // 禁止根 master-only：composer 渲染 Workspace: NONE 而非 degraded。
      noWorkspace: this.noWorkspace ? { reason: this.noWorkspace.reason } : null,
      retrieved,
      budget: this.configLoad.config.contextBudgetBytes,
      // FR-03 首跑引导判定的单一真源（host-neutral，见 onboarding.ts）：
      // master＝USER.md 仍为骨架或为空；workspace＝publicRole 为空。避免此处
      // 内联判据与 onboarding.ts 分叉（空 USER.md 亦视为未设置，属正确语义）。
      onboarding: detectOnboardingNeed(layers.master, layers.workspace),
    };
  }

  /** 检索（§6.7：workspace memory、decisions、近期 daily）。 */
  retrieve(prompt: string, limit?: number): RetrievedMemoryItem[] {
    if (!this.workspaceStore || !this.resolved || this.needsRebind) return [];
    try {
      const docs = this.workspaceStore.buildSearchDocuments(this.resolved.workspaceId);
      return retrieveRelevant(prompt, docs, limit !== undefined ? { limit } : {});
    } catch {
      return [];
    }
  }

  /**
   * 组合本 turn 注入文本（ADR-11 安全 checkpoint 语义）：
   * - session_start／Master revision 变更（无未完成工具链）→ 重建核心前缀；
   * - 其余 turn 复用快照字节（保护 prompt cache），仅检索段每 turn 变化。
   */
  overlayForTurn(prompt: string, options: { readonly isSessionStart: boolean }): {
    readonly text: string;
    readonly compose: ComposeResult;
    readonly refreshed: boolean;
  } {
    const layers = this.loadLayers();
    const retrieved = this.retrieve(prompt);
    const compose = composeContext(this.composeInput(layers, retrieved));
    const refresh = shouldRefreshCore(this.coreSnapshot, {
      isSessionStart: options.isSessionStart,
      currentMasterRevision: compose.overlay.masterRevision,
      // before_agent_start 时刻位于工具链之外（prompt 已提交、agent loop 未启动）。
      turnHasOpenToolChain: false,
    });
    if (refresh || this.coreSnapshot === null) {
      this.coreSnapshot = takeCoreSnapshot(
        this.composeInput(layers, retrieved).workspaceId,
        compose,
        options.isSessionStart ? "session-start" : "controlled-refresh",
      );
      return { text: compose.text, compose, refreshed: true };
    }
    return {
      text: renderTurnText(this.coreSnapshot, compose.retrievedText),
      compose,
      refreshed: false,
    };
  }

  /** /memory-preview-context 输入（只读）。 */
  previewInput(query: string): ComposeInput {
    const layers = this.loadLayers();
    return this.composeInput(layers, query.trim().length > 0 ? this.retrieve(query) : []);
  }

  /** 当前各层 revision（工具返回与 CAS 缺省基准）。 */
  currentRevisions(): { readonly master: Revision | null; readonly workspace: Revision | null } {
    const layers = this.loadLayers();
    return {
      master: layers.master?.manifest.revision ?? null,
      workspace: layers.workspace?.meta.revision ?? null,
    };
  }

  agentName(): string {
    if (this.noWorkspace) return "(master-only)";
    if (!this.resolved) return "unbound";
    if (this.registry) {
      const meta = readWorkspaceMeta(registryLayout(this.storageRoot), this.resolved.workspaceId);
      if (meta) return meta.agentName;
    }
    return this.resolved.workspaceId;
  }

  statusSnapshot(): StatusSnapshot {
    const layers = this.loadLayers();
    const masterOk = layers.master !== null;
    // read-only 的写封锁是访问级别使然，不代表存储退化——健康判定豁免，
    // 使 statusline 与同一存储上的 full runtime（Pi footer）逐字一致。
    const writesDegraded = this.writesBlocked && this.access === "full";
    if (this.noWorkspace) {
      // 禁止根 master-only（§7.1 规则 2）：无工作区不参与健康判定。
      const health = !this.available
        ? "error"
        : !masterOk || writesDegraded || this.degradedReasons.length > 0
          ? "degraded"
          : "healthy";
      return {
        agentName: "(master-only)",
        layers: "master-only(no-workspace)",
        revision: 0,
        health,
      };
    }
    const workspaceOk = layers.workspace !== null;
    const layerLabel =
      masterOk && workspaceOk
        ? "master+workspace"
        : masterOk
          ? "master-only(degraded)"
          : workspaceOk
            ? "workspace-only(degraded)"
            : "unavailable";
    const health = !this.available
      ? "error"
      : !masterOk || !workspaceOk || writesDegraded || this.degradedReasons.length > 0
        ? "degraded"
        : "healthy";
    return {
      agentName: this.agentName(),
      layers: layerLabel,
      revision: layers.workspace?.meta.revision ?? 0,
      health,
    };
  }

  /** 是否处于可确认模式（工具面 needsConfirmation 提示用）。 */
  confirmationCapable(): boolean {
    return modeSupportsConfirmation(this.host.mode) && this.host.hasUI;
  }

  /**
   * session_shutdown 有限 flush（Phase 6 工作项 3）：清理运行时引用。
   * 存储层写入全部同步完成于各操作内，无挂起缓冲——本方法在 timeBudgetMs
   * 内返回，绝不无限阻塞退出。
   */
  async dispose(timeBudgetMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeBudgetMs;
    try {
      // 预留：未来挂起的异步 flush 在此按 deadline 收敛。
      void deadline;
      this.coreSnapshot = null;
    } catch {
      // shutdown 路径不抛错。
    }
  }
}

/**
 * SQLite 不可用时的只读解析兜底：纯函数匹配，不注册、不写 Registry。
 * 禁止根 cwd 同样置位 noWorkspace——CC statusline 只读路径与 full 逐字一致。
 */
function readOnlyResolve(options: RuntimeOptions): {
  readonly resolved: ResolvedWorkspace | null;
  readonly noWorkspace: NoWorkspaceResolution | null;
} {
  try {
    const registry = new RegistryStore(options.storageRoot);
    const doc = registry.load();
    const match = resolveWorkspaceMatch(options.cwd, doc, createFsResolverEnv());
    if (match.kind === "no-workspace") {
      return {
        resolved: null,
        noWorkspace: { kind: "no-workspace", rootPath: match.rootPath, reason: match.reason },
      };
    }
    if (match.kind === "new" || match.kind === "fs-identity") {
      return { resolved: null, noWorkspace: null };
    }
    return {
      resolved: {
        kind: "workspace",
        workspaceId: match.workspaceId,
        rootPath: match.rootPath,
        matchedBy: match.kind,
        isNew: false,
        needsRebindConfirmation: false,
        rebindProposal: null,
      },
      noWorkspace: null,
    };
  } catch {
    return { resolved: null, noWorkspace: null };
  }
}

/** 用户 prompt 是否明确要求持久化（§6.8 写入意图启发式，确定性正则）。 */
export function promptRequestsPersistence(prompt: string): boolean {
  return /(记住|记下|记录到|写入记忆|存入记忆|保存到记忆|加入记忆|长期记忆|update (the )?memory|remember (this|that|it)|memorize|save (this |that |it )?(in|into|to) (your )?memory|note (this|that|it) down)/i.test(
    prompt,
  );
}

/** workspace 内容文件缺失时的空 hash 兜底工具（工具 read 动作用）。 */
export function safeReadFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
}
