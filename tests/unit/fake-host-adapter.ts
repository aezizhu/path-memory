/**
 * Fake host adapter（03-完整开发计划 Phase 2 工作项 5）。
 *
 * 为全部核心测试提供 host-neutral 六 ports 的内存实现：
 * 核心单测通过它构造依赖，无需 Pi `ExtensionContext`（AC-19）。
 * ConfirmationPort 遵守 fail-closed 契约：非交互模式绝不返回 approved。
 */
import type {
  HostContextPort,
  HostMode,
  ContextInjectorPort,
  ContextOverlay,
  ConfirmationPort,
  ConfirmationRequest,
  ConfirmationDecision,
  StatusPort,
  StatusSnapshot,
  AgentExecutorPort,
  AgentSpawnSpec,
  AgentExecutionHandle,
  AgentExecutionEvent,
  MemoryBackendPort,
  BackendReadResult,
  BackendWriteRequest,
  BackendWriteResult,
} from "../../src/core/ports/index.js";
import type {
  WorkspaceId,
  MasterMemory,
  WorkspaceMemory,
  WorkspaceIdentity,
  MemoryProposal,
  HandoffEnvelope,
  Revision,
} from "../../src/core/domain/index.js";

export interface FakeHostOptions {
  cwd?: string;
  mode?: HostMode;
  projectTrusted?: boolean;
  sessionId?: string | null;
  env?: Record<string, string>;
  /** 交互模式下用户对每次确认的应答脚本（默认全部 approve）。 */
  confirmationScript?: Array<"approve" | "deny">;
}

export class FakeHostContext implements HostContextPort {
  readonly cwd: string;
  readonly mode: HostMode;
  readonly sessionId: string | null;
  private readonly trusted: boolean;
  private readonly env: Record<string, string>;

  constructor(options: FakeHostOptions = {}) {
    this.cwd = options.cwd ?? "/fake/workspace";
    this.mode = options.mode ?? "tui";
    this.trusted = options.projectTrusted ?? true;
    this.sessionId = options.sessionId ?? "fake-session";
    this.env = options.env ?? {};
  }

  get hasUI(): boolean {
    // tui＝原生交互 UI；rpc＝经协议取得明确确认应答（§12），同样可确认。
    return this.mode === "tui" || this.mode === "rpc";
  }

  isProjectTrusted(): boolean {
    return this.trusted;
  }

  getEnv(name: string): string | undefined {
    return this.env[name];
  }
}

export class FakeContextInjector implements ContextInjectorPort {
  readonly injected: ContextOverlay[] = [];

  injectOverlay(overlay: ContextOverlay): void {
    this.injected.push(overlay);
  }
}

export class FakeConfirmation implements ConfirmationPort {
  readonly requests: ConfirmationRequest[] = [];
  private readonly host: HostContextPort;
  private readonly script: Array<"approve" | "deny">;
  private proposalCounter = 0;
  /** 非交互路径策略：直接拒绝，或转 proposal（§6.8 两种合法出口）。 */
  nonInteractiveBehavior: "deny" | "proposal" = "deny";

  constructor(host: HostContextPort, script: Array<"approve" | "deny"> = []) {
    this.host = host;
    this.script = script;
  }

  async confirm(request: ConfirmationRequest): Promise<ConfirmationDecision> {
    this.requests.push(request);
    // fail-closed：无交互 UI 时绝不 approved。
    if (!this.host.hasUI) {
      if (this.nonInteractiveBehavior === "proposal") {
        this.proposalCounter += 1;
        return {
          outcome: "proposal-created",
          proposalId: `fake-proposal-${this.proposalCounter}`,
        };
      }
      return { outcome: "denied", reason: "non-interactive" };
    }
    const answer = this.script.shift() ?? "approve";
    return answer === "approve"
      ? { outcome: "approved" }
      : { outcome: "denied", reason: "user-denied" };
  }
}

export class FakeStatus implements StatusPort {
  readonly snapshots: StatusSnapshot[] = [];
  readonly notices: Array<{ level: "info" | "warning" | "error"; message: string }> = [];

  updateStatus(snapshot: StatusSnapshot): void {
    this.snapshots.push(snapshot);
  }

  notify(level: "info" | "warning" | "error", message: string): void {
    this.notices.push({ level, message });
  }
}

/** 事件脚本化的假执行器：不 spawn 真进程。 */
export class FakeAgentExecutor implements AgentExecutorPort {
  readonly spawned: AgentSpawnSpec[] = [];
  /** 每次 spawn 播放的事件脚本（默认正常完成）。 */
  script: AgentExecutionEvent[] = [
    { type: "message", text: "done" },
    { type: "usage", inputTokens: 10, outputTokens: 5 },
    { type: "exit", exitCode: 0 },
  ];
  /** 置 true 模拟 spawn-error（可执行缺失等）。 */
  failSpawn = false;
  killed = 0;

  async spawn(spec: AgentSpawnSpec): Promise<AgentExecutionHandle> {
    if (this.failSpawn) {
      throw new Error("fake spawn failure");
    }
    this.spawned.push(spec);
    const events = this.script;
    const self = this;
    return {
      pid: 4242,
      events: (async function* () {
        yield* events;
      })(),
      async kill() {
        self.killed += 1;
      },
    };
  }
}

interface StoredFile {
  content: string;
  revision: Revision;
}

/** 内存版 MemoryBackendPort：CAS 语义 + 可注入 degraded／降级。 */
export class FakeMemoryBackend implements MemoryBackendPort {
  master: MasterMemory | null = null;
  readonly workspaces = new Map<WorkspaceId, WorkspaceMemory>();
  readonly registry = new Map<WorkspaceId, WorkspaceIdentity>();
  readonly proposals = new Map<string, MemoryProposal>();
  readonly handoffs = new Map<string, HandoffEnvelope>();
  private readonly files = new Map<string, StoredFile>();
  /** 置为字符串可让一切读取返回 degraded（模拟存储故障）。 */
  degradedError: string | null = null;
  /** 模拟 fsync 不可用平台：写结果 durability 变 reduced。 */
  reducedDurability = false;

  private key(request: BackendWriteRequest): string {
    return `${request.layer}:${request.workspaceId ?? "master"}:${request.targetFile}`;
  }

  private read<T>(value: T | undefined | null): BackendReadResult<T> {
    if (this.degradedError !== null) {
      return { ok: false, degraded: true, error: this.degradedError };
    }
    if (value === undefined || value === null) {
      return { ok: false, degraded: true, error: "not found" };
    }
    return { ok: true, value };
  }

  async loadMaster(): Promise<BackendReadResult<MasterMemory>> {
    return this.read(this.master);
  }

  async loadWorkspace(id: WorkspaceId): Promise<BackendReadResult<WorkspaceMemory>> {
    return this.read(this.workspaces.get(id));
  }

  async listWorkspaces(): Promise<
    BackendReadResult<ReadonlyMap<WorkspaceId, WorkspaceIdentity>>
  > {
    return this.read(this.registry);
  }

  async write(request: BackendWriteRequest): Promise<BackendWriteResult> {
    const key = this.key(request);
    const current = this.files.get(key) ?? { content: "", revision: 0 };
    if (request.baseRevision !== current.revision) {
      return {
        ok: false,
        revision: current.revision,
        readBackVerified: false,
        durability: this.reducedDurability ? "reduced" : "full",
        error: `revision conflict: base ${request.baseRevision} != current ${current.revision}`,
      };
    }
    const next = { content: request.content, revision: current.revision + 1 };
    this.files.set(key, next);
    return {
      ok: true,
      revision: next.revision,
      readBackVerified: true,
      durability: this.reducedDurability ? "reduced" : "full",
      error: null,
    };
  }

  private writeOk(): BackendWriteResult {
    return {
      ok: true,
      revision: 1,
      readBackVerified: true,
      durability: this.reducedDurability ? "reduced" : "full",
      error: null,
    };
  }

  async saveProposal(proposal: MemoryProposal): Promise<BackendWriteResult> {
    this.proposals.set(proposal.proposalId, proposal);
    return this.writeOk();
  }

  async loadProposal(
    _workspaceId: WorkspaceId,
    proposalId: string,
  ): Promise<BackendReadResult<MemoryProposal>> {
    return this.read(this.proposals.get(proposalId));
  }

  async saveHandoff(envelope: HandoffEnvelope): Promise<BackendWriteResult> {
    this.handoffs.set(envelope.handoffId, envelope);
    return this.writeOk();
  }

  async loadHandoff(handoffId: string): Promise<BackendReadResult<HandoffEnvelope>> {
    return this.read(this.handoffs.get(handoffId));
  }
}

/** 六 ports 一次装配（核心测试的标准入口）。 */
export interface FakeHost {
  context: FakeHostContext;
  injector: FakeContextInjector;
  confirmation: FakeConfirmation;
  status: FakeStatus;
  executor: FakeAgentExecutor;
  backend: FakeMemoryBackend;
}

export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const context = new FakeHostContext(options);
  return {
    context,
    injector: new FakeContextInjector(),
    confirmation: new FakeConfirmation(context, options.confirmationScript ?? []),
    status: new FakeStatus(),
    executor: new FakeAgentExecutor(),
    backend: new FakeMemoryBackend(),
  };
}
