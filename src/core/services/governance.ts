/**
 * GovernanceService（03-完整开发计划 Phase 5 工作项 2–7／11／13，
 * 02-架构方案 §6.8／§6.9／§9.3／§9.4）。
 *
 * 记忆写入的唯一治理入口：政策授权（policy-engine）→ 内容扫描
 *（scanner-gate）→ 确认（ConfirmationPort，fail closed）→ 备份（§9.3）
 * → CAS 写（store 层）→ 审计。核心不变量：
 *
 * - 模型自主学习只落 proposal，不直接写长期事实；
 * - 写 Master 必须确认；promote 展示 diff 后确认；
 * - forget(workspace)＝确认＋备份可恢复；forget(master)＝仅生成待确认
 *   proposal（AC-20／AC-21）；
 * - restore＝forget 的逆操作：从 backups/ 恢复＝携带 base revision 的
 *   普通写入，必须确认，非交互 fail closed；
 * - export 目标 canonicalize＋确认，禁写业务项目目录与中央根；
 * - 任何写失败绝不返回成功（store 抛错在此收敛为 ok:false）。
 */
import type { Revision, WorkspaceId } from "../domain/ids.js";
import { MASTER_SCOPE_ID, asWorkspaceId } from "../domain/ids.js";
import type { MasterFileName } from "../domain/master-memory.js";
import type {
  EvidenceStatus,
  MemoryProposal,
  ProposalKind,
  ProposalSource,
} from "../domain/memory-proposal.js";
import type { ConfirmationPort } from "../ports/confirmation-port.js";
import type { ConfirmableAction } from "../ports/confirmation-port.js";
import type { HostContextPort } from "../ports/host-context-port.js";
import { authorizeWrite } from "../policy/policy-engine.js";
import type { MutationKind, WriteTarget } from "../policy/policy-engine.js";
import type { WriteIntent } from "../policy/write-intent.js";
import { applyScannerGate } from "../policy/scanner-gate.js";
import type { ScanActor } from "../policy/scanner-gate.js";
import type { ScanFinding, ScannerConfig } from "../../storage/markdown/content-scanner.js";
import { MasterStore } from "./master-store.js";
import { WorkspaceStore } from "./workspace-store.js";
import type { StoreWriteResult, WorkspaceWritableFile } from "./workspace-store.js";
import { ProposalStore, newProposalId } from "../../storage/markdown/proposal-store.js";
import { BackupStore } from "../../storage/backups.js";
import type { BackupRecord } from "../../storage/backups.js";
import { QuarantineStore } from "../../storage/quarantine.js";
import type { RegistryStore } from "../../storage/registry/registry-store.js";
import { registryLayout } from "../../storage/registry/registry-paths.js";
import { appendAuditLineSync, nowSingaporeIso, sha256Hex } from "../../storage/registry/atomic-file.js";
import { atomicWriteFileSync } from "../../storage/registry/atomic-file.js";
import { assertInsideRoot, assertOutsideRoots } from "../../storage/path-guard.js";
import { diffLines } from "./text-diff.js";
import { forbiddenWorkspaceRootReason } from "./resolver.js";
import { MODEL_GENERATED_ANNOTATION } from "./memory-entry.js";

export interface GovernanceWriteResult {
  readonly ok: boolean;
  readonly outcome: "written" | "proposal-created" | "denied" | "error";
  /** 写成功后的新 revision；未写为 null。 */
  readonly revision: Revision | null;
  readonly proposalId: string | null;
  readonly backupId: string | null;
  readonly readBackVerified: boolean;
  readonly durability: "full" | "reduced" | null;
  readonly error: string | null;
  readonly scannerFindings: readonly ScanFinding[];
}

function denied(error: string, findings: readonly ScanFinding[] = []): GovernanceWriteResult {
  return {
    ok: false,
    outcome: "denied",
    revision: null,
    proposalId: null,
    backupId: null,
    readBackVerified: false,
    durability: null,
    error,
    scannerFindings: findings,
  };
}

function errored(error: string): GovernanceWriteResult {
  return {
    ok: false,
    outcome: "error",
    revision: null,
    proposalId: null,
    backupId: null,
    readBackVerified: false,
    durability: null,
    error,
    scannerFindings: [],
  };
}

export interface GovernanceOptions {
  readonly storageRoot: string;
  readonly host: HostContextPort;
  readonly confirmation: ConfirmationPort;
  readonly masterStore: MasterStore;
  readonly workspaceStore: WorkspaceStore;
  readonly proposalStore: ProposalStore;
  readonly registryStore?: RegistryStore;
  readonly scannerConfig?: ScannerConfig;
  readonly clock?: () => number;
}

export interface GovernedWriteRequest {
  readonly target: WriteTarget;
  /** workspace 层目标必填。 */
  readonly workspaceId: WorkspaceId | null;
  readonly content: string;
  readonly baseRevision: Revision;
  readonly intent: WriteIntent;
  readonly mutation: MutationKind;
  readonly reason: string;
  readonly actor: ScanActor;
  /** 用户明确请求对 scanner 启发式误报发起 override（§6.8）。 */
  readonly requestOverride?: boolean;
}

export class GovernanceService {
  private readonly storageRoot: string;
  private readonly host: HostContextPort;
  private readonly confirmation: ConfirmationPort;
  private readonly master: MasterStore;
  private readonly workspace: WorkspaceStore;
  private readonly proposals: ProposalStore;
  private readonly registry: RegistryStore | null;
  private readonly scannerConfig: ScannerConfig;
  private readonly auditDir: string;
  private readonly clock: () => number;
  readonly quarantine: QuarantineStore;

  constructor(options: GovernanceOptions) {
    this.storageRoot = options.storageRoot;
    this.host = options.host;
    this.confirmation = options.confirmation;
    this.master = options.masterStore;
    this.workspace = options.workspaceStore;
    this.proposals = options.proposalStore;
    this.registry = options.registryStore ?? null;
    this.scannerConfig = options.scannerConfig ?? {};
    this.auditDir = registryLayout(options.storageRoot).auditDir;
    this.clock = options.clock ?? Date.now;
    this.quarantine = new QuarantineStore(options.storageRoot, { clock: this.clock });
  }

  get backups(): BackupStore {
    return this.workspace.backups;
  }

  // ── 加载（外部编辑检测 → 投影重放联动，§9.4 第 2＋4 条） ────────────

  /**
   * 加载 workspace；检测到手工身份编辑（identityRevision 已递增）时
   * 立即执行 Registry 投影重放（projection-repair 第二笔审计），保证
   * 手工修改的 Agent 名称同步到 public-agents.json（FR-31 必测路径）。
   */
  loadWorkspace(workspaceId: WorkspaceId): ReturnType<WorkspaceStore["load"]> {
    const result = this.workspace.load(workspaceId);
    if (result.ok && result.identityFieldsChanged && this.registry) {
      this.registry.repairProjections();
    }
    return result;
  }

  // ── 治理写入（政策 → 扫描 → 确认 → 备份 → CAS） ────────────────────

  async write(request: GovernedWriteRequest): Promise<GovernanceWriteResult> {
    // 目标定位与 ID 校验（§11.2：workspace ID 只能是验证后的 UUID）。
    const needsWorkspace = request.target.layer !== "master";
    if (needsWorkspace && (request.workspaceId === null || !asWorkspaceId(request.workspaceId))) {
      return denied(`invalid workspace id (must be UUID): ${String(request.workspaceId)}`);
    }

    // 政策授权（§6.8 政策表）。
    const decision = authorizeWrite({
      target: request.target,
      intent: request.intent,
      mutation: request.mutation,
      mode: this.host.mode,
    });
    if (decision.decision === "deny") {
      return denied(decision.reason);
    }

    // 内容扫描（长期层与 daily／proposal 层一律过 scanner）。
    const targetLabel =
      request.target.layer === "master"
        ? `master/${request.target.file}`
        : request.target.layer === "workspace"
          ? `workspace:${request.workspaceId}/${request.target.file}`
          : `workspace:${request.workspaceId}/${request.target.layer}`;
    const scan = await applyScannerGate({
      content: request.content,
      host: this.host,
      confirmation: this.confirmation,
      auditDir: this.auditDir,
      config: this.scannerConfig,
      actor: request.actor,
      requestOverride: request.requestOverride,
      targetLabel,
    });
    if (!scan.allowed) {
      return denied(scan.error ?? "blocked by content scanner", scan.findings);
    }

    // proposal-only：模型自主长期写入转 proposal（政策工作项 3）。
    if (decision.decision === "proposal-only") {
      if (request.target.layer === "workspace-daily" || request.target.layer === "workspace-proposal") {
        return denied(decision.reason); // 政策矛盾防御：daily 层不应走到这里
      }
      // master 目标的 proposal 挂在发起 workspace 下（proposals/ 物理位置）；
      // master-only（no-workspace）会话无发起 workspace → 锚定 MASTER_SCOPE_ID
      // 保留哨兵（§6.6.1：master 引导在该模式仍注入，写路径必须可达）。
      const proposalAnchor =
        request.workspaceId === null ? MASTER_SCOPE_ID : asWorkspaceId(request.workspaceId);
      if (!proposalAnchor) {
        return denied(`invalid workspace id (must be UUID): ${String(request.workspaceId)}`);
      }
      const proposal = this.buildProposal({
        workspaceId: proposalAnchor,
        kind: request.target.layer === "master" ? "promote" : "write",
        targetLayer: request.target.layer,
        targetFile: request.target.file,
        baseRevision: request.baseRevision,
        proposedContent: request.content,
        title: request.reason.slice(0, 120),
        reason: request.reason,
        source: "model",
        evidenceStatus: "unverified",
        confidence: 0.5,
      });
      if (!proposal.ok) return errored(proposal.error ?? "proposal save failed");
      return {
        ok: true,
        outcome: "proposal-created",
        revision: null,
        proposalId: proposal.proposalId,
        backupId: null,
        readBackVerified: false,
        durability: null,
        error: null,
        scannerFindings: scan.findings,
      };
    }

    // 确认（fail closed：非交互模式 ConfirmationPort 绝不 approved）。
    let backupRequired = decision.backupRequired;
    if (decision.decision === "requires-confirmation") {
      const confirmed = await this.confirmOrFail(decision.action, request, targetLabel);
      if (confirmed !== null) return confirmed;
      backupRequired = true;
    }

    return this.executeWrite(request, backupRequired, scan.findings);
  }

  /** 确认失败时返回终局结果；成功返回 null 继续。 */
  private async confirmOrFail(
    action: ConfirmableAction,
    request: GovernedWriteRequest,
    targetLabel: string,
  ): Promise<GovernanceWriteResult | null> {
    const current = this.readCurrentContent(request);
    const diff = current === null ? null : diffLines(current, request.content);
    const decision = await this.confirmation.confirm({
      action,
      title: `${action}: ${targetLabel}`,
      detail: `原因：${request.reason}\n变更形态：${request.mutation}\nbase revision：${request.baseRevision}`,
      diff,
    });
    if (decision.outcome === "approved") return null;
    if (decision.outcome === "proposal-created") {
      return {
        ok: true,
        outcome: "proposal-created",
        revision: null,
        proposalId: decision.proposalId,
        backupId: null,
        readBackVerified: false,
        durability: null,
        error: null,
        scannerFindings: [],
      };
    }
    return denied(`confirmation denied: ${decision.reason}`);
  }

  private readCurrentContent(request: GovernedWriteRequest): string | null {
    try {
      if (request.target.layer === "master") {
        const load = this.master.load();
        if (!load.ok) return null;
        const map = {
          "BASE_IDENTITY.md": load.value.baseIdentity,
          "USER.md": load.value.user,
          "PRINCIPLES.md": load.value.principles,
          "MEMORY.md": load.value.memory,
        } as const;
        return map[request.target.file].content;
      }
      if (request.target.layer === "workspace" && request.workspaceId) {
        const load = this.workspace.load(request.workspaceId);
        if (!load.ok) return null;
        return request.target.file === "MEMORY.md"
          ? load.value.memory.content
          : load.value.decisions.content;
      }
    } catch {
      return null;
    }
    return null;
  }

  /** 写失败绝不返回成功：store 抛错在此收敛为 ok:false（Exit Gate）。 */
  private executeWrite(
    request: GovernedWriteRequest,
    backupRequired: boolean,
    findings: readonly ScanFinding[],
  ): GovernanceWriteResult {
    try {
      // 符号链接逃逸护栏：写前断言目标物理路径仍在中央根内（§11.2）。
      if (request.target.layer !== "master" && request.workspaceId) {
        assertInsideRoot(this.storageRoot, this.workspace.layout.workspaceDir(request.workspaceId));
      }
      const backup = backupRequired
        ? { kind: request.mutation === "delete" ? ("forget" as const) : ("overwrite" as const), reason: request.reason }
        : undefined;

      let result: StoreWriteResult;
      if (request.target.layer === "master") {
        result = this.master.write({
          fileName: request.target.file,
          content: request.content,
          baseRevision: request.baseRevision,
          reason: request.reason,
          backup,
        });
      } else if (request.target.layer === "workspace") {
        result = this.workspace.write({
          workspaceId: request.workspaceId!,
          fileName: request.target.file as WorkspaceWritableFile,
          content: request.content,
          baseRevision: request.baseRevision,
          reason: request.reason,
          backup,
        });
      } else {
        return errored(`unsupported governed write target: ${request.target.layer}`);
      }

      if (!result.ok) {
        return {
          ok: false,
          outcome: "error",
          revision: result.revision,
          proposalId: null,
          backupId: result.backupId,
          readBackVerified: result.readBackVerified,
          durability: result.durability,
          error: result.error,
          scannerFindings: findings,
        };
      }
      return {
        ok: true,
        outcome: "written",
        revision: result.revision,
        proposalId: null,
        backupId: result.backupId,
        readBackVerified: result.readBackVerified,
        durability: result.durability,
        error: null,
        scannerFindings: findings,
      };
    } catch (error) {
      return errored(`write failed: ${String(error)}`);
    }
  }

  // ── daily（模型自主层：scanner＋"模型生成、未验证"标注） ────────────

  async writeDaily(
    workspaceId: WorkspaceId,
    date: string,
    content: string,
    actor: ScanActor,
  ): Promise<GovernanceWriteResult> {
    const scan = await applyScannerGate({
      content,
      host: this.host,
      confirmation: this.confirmation,
      auditDir: this.auditDir,
      config: this.scannerConfig,
      actor,
      requestOverride: false,
      targetLabel: `workspace:${workspaceId}/daily/${date}`,
    });
    if (!scan.allowed) return denied(scan.error ?? "blocked by content scanner", scan.findings);
    const annotated =
      actor === "model" && !content.startsWith(MODEL_GENERATED_ANNOTATION)
        ? `${MODEL_GENERATED_ANNOTATION}\n${content}`
        : content;
    try {
      const result = this.workspace.writeDaily(workspaceId, date, annotated);
      if (!result.ok) return errored(result.error ?? "daily write failed");
      return {
        ok: true,
        outcome: "written",
        revision: result.revision,
        proposalId: null,
        backupId: null,
        readBackVerified: result.readBackVerified,
        durability: result.durability,
        error: null,
        scannerFindings: scan.findings,
      };
    } catch (error) {
      return errored(`daily write failed: ${String(error)}`);
    }
  }

  // ── proposal（模型自动学习唯一落点） ────────────────────────────────

  private buildProposal(input: {
    readonly workspaceId: WorkspaceId;
    readonly kind: ProposalKind;
    readonly targetLayer: "master" | "workspace";
    readonly targetFile: string;
    readonly baseRevision: Revision;
    readonly proposedContent: string;
    readonly title: string;
    readonly reason: string;
    readonly source: ProposalSource;
    readonly evidenceStatus: EvidenceStatus;
    readonly confidence: number;
  }): { readonly ok: boolean; readonly proposalId: string; readonly error: string | null } {
    const epochMs = this.clock();
    const proposalId = newProposalId(epochMs);
    const proposal: MemoryProposal = {
      schemaVersion: 1,
      proposalId,
      workspaceId: input.workspaceId,
      kind: input.kind,
      title: input.title,
      change: {
        targetLayer: input.targetLayer,
        targetFile: input.targetFile,
        baseRevision: input.baseRevision,
        proposedContent: input.proposedContent,
        diff: null,
      },
      reason: input.reason,
      source: input.source,
      evidenceStatus: input.evidenceStatus,
      confidence: input.confidence,
      createdAt: nowSingaporeIso(epochMs),
      status: "pending",
      decidedAt: null,
      decidedBy: null,
    };
    const saved = this.proposals.save(proposal);
    return { ok: saved.ok, proposalId, error: saved.error };
  }

  /**
   * 模型自主学习入口：scanner 后仅落 proposal（工作项 3）。
   * workspaceId=null 仅限 master 目标（master-only 会话）：锚定
   * MASTER_SCOPE_ID；workspace 目标必须携带真实发起 workspace。
   */
  async propose(input: {
    readonly workspaceId: WorkspaceId | null;
    readonly kind: ProposalKind;
    readonly targetLayer: "master" | "workspace";
    readonly targetFile: string;
    readonly baseRevision: Revision;
    readonly proposedContent: string;
    readonly title: string;
    readonly reason: string;
    readonly source: ProposalSource;
    readonly evidenceStatus: EvidenceStatus;
    readonly confidence: number;
  }): Promise<GovernanceWriteResult> {
    const anchor =
      input.workspaceId === null
        ? input.targetLayer === "master"
          ? MASTER_SCOPE_ID
          : null
        : asWorkspaceId(input.workspaceId);
    if (!anchor) {
      return denied(`invalid workspace id (must be UUID): ${String(input.workspaceId)}`);
    }
    const scan = await applyScannerGate({
      content: input.proposedContent,
      host: this.host,
      confirmation: this.confirmation,
      auditDir: this.auditDir,
      config: this.scannerConfig,
      actor: input.source === "user" ? "user" : "model",
      requestOverride: false,
      targetLabel: `proposal:${input.targetLayer}/${input.targetFile}`,
    });
    if (!scan.allowed) return denied(scan.error ?? "blocked by content scanner", scan.findings);
    const saved = this.buildProposal({ ...input, workspaceId: anchor });
    if (!saved.ok) return errored(saved.error ?? "proposal save failed");
    return {
      ok: true,
      outcome: "proposal-created",
      revision: null,
      proposalId: saved.proposalId,
      backupId: null,
      readBackVerified: false,
      durability: null,
      error: null,
      scannerFindings: scan.findings,
    };
  }

  // ── promote／forget-master 应用：diff ＋ confirm ＋ CAS（工作项 4／13） ──

  /**
   * 应用待审 proposal（promote／write／forget-master）：以磁盘当前内容
   * 生成 diff → ConfirmationPort 确认（fail closed）→ 以 approved-proposal
   * 意图执行 CAS 写（覆盖类强制备份）→ proposal 终态化＋审计。
   */
  async applyProposal(workspaceId: WorkspaceId, proposalId: string): Promise<GovernanceWriteResult> {
    const proposal = this.proposals.load(workspaceId, proposalId);
    if (!proposal) return denied(`proposal not found: ${proposalId}`);
    if (proposal.status !== "pending") {
      return denied(`proposal is ${proposal.status}, only pending proposals can be applied`);
    }
    if (
      proposal.kind !== "promote" &&
      proposal.kind !== "write" &&
      proposal.kind !== "forget-master"
    ) {
      return denied(`proposal kind '${proposal.kind}' is not applied via applyProposal`);
    }

    const target: WriteTarget =
      proposal.change.targetLayer === "master"
        ? { layer: "master", file: proposal.change.targetFile as MasterFileName }
        : { layer: "workspace", file: proposal.change.targetFile as "MEMORY.md" | "DECISIONS.md" };
    const mutation: MutationKind = proposal.kind === "forget-master" ? "delete" : "overwrite";
    const request: GovernedWriteRequest = {
      target,
      workspaceId,
      content: proposal.change.proposedContent,
      baseRevision: proposal.change.baseRevision,
      intent: { kind: "approved-proposal", proposalId },
      mutation,
      reason: proposal.reason,
      actor: "user",
    };

    // diff＋确认：promote／forget-master 必须展示 diff（§6.10）。
    const current = this.readCurrentContent(request);
    if (current === null) {
      return errored("cannot load current content for diff（store degraded?）");
    }
    const diff = diffLines(current, proposal.change.proposedContent);
    const action: ConfirmableAction =
      proposal.kind === "forget-master" ? "delete" : proposal.kind === "promote" ? "promote" : "overwrite";
    const decision = await this.confirmation.confirm({
      action,
      title: `${proposal.kind}: ${proposal.title}`,
      detail:
        `目标：${proposal.change.targetLayer}/${proposal.change.targetFile}\n` +
        `来源：${proposal.source}（confidence ${proposal.confidence}, evidence ${proposal.evidenceStatus}）\n` +
        `原因：${proposal.reason}`,
      diff,
    });
    if (decision.outcome !== "approved") {
      const reason = decision.outcome === "denied" ? decision.reason : "converted to proposal";
      return denied(`confirmation denied: ${reason}`);
    }

    // 扫描仍然强制（proposal 内容可能在存放期间被手工替换）。
    const scan = await applyScannerGate({
      content: proposal.change.proposedContent,
      host: this.host,
      confirmation: this.confirmation,
      auditDir: this.auditDir,
      config: this.scannerConfig,
      actor: "user",
      requestOverride: false,
      targetLabel: `apply-proposal:${proposalId}`,
    });
    if (!scan.allowed) return denied(scan.error ?? "blocked by content scanner", scan.findings);

    const written = this.executeWrite(request, true, scan.findings);
    if (!written.ok) return written;
    this.proposals.decide(workspaceId, proposalId, "approved", "user");
    appendAuditLineSync(this.auditDir, {
      event: proposal.kind === "forget-master" ? "forget-master-applied" : "promote-applied",
      workspaceId,
      proposalId,
      revision: written.revision,
      backupId: written.backupId,
    });
    return { ...written, proposalId };
  }

  rejectProposal(workspaceId: WorkspaceId, proposalId: string): boolean {
    return this.proposals.decide(workspaceId, proposalId, "rejected", "user") !== null;
  }

  // ── forget（工作项 5／13）─────────────────────────────────────────────

  /**
   * forget(workspace)：确认＋备份的可恢复删除（AC-20 前半）。
   * newContent 为删除目标条目后的文件内容（调用方计算）；备份保留
   * 删除前完整内容，restore 由 backups/ 恢复。
   */
  async forgetWorkspace(input: {
    readonly workspaceId: WorkspaceId;
    readonly fileName: WorkspaceWritableFile;
    readonly newContent: string;
    readonly baseRevision: Revision;
    readonly reason: string;
  }): Promise<GovernanceWriteResult> {
    const result = await this.write({
      target: { layer: "workspace", file: input.fileName },
      workspaceId: input.workspaceId,
      content: input.newContent,
      baseRevision: input.baseRevision,
      intent: { kind: "explicit-user-request", reason: input.reason },
      mutation: "delete",
      reason: input.reason,
      actor: "user",
    });
    if (result.ok && result.outcome === "written") {
      appendAuditLineSync(this.auditDir, {
        event: "forget-workspace",
        workspaceId: input.workspaceId,
        file: input.fileName,
        revision: result.revision,
        backupId: result.backupId,
      });
    }
    return result;
  }

  /**
   * forget(master)：任何模式下都仅生成待确认 proposal（AC-21）——
   * 实际删除必须经 applyProposal 的 diff＋确认流程。
   * workspaceId=null（master-only 会话）：proposal 锚定 MASTER_SCOPE_ID。
   */
  async forgetMaster(input: {
    readonly workspaceId: WorkspaceId | null;
    readonly fileName: MasterFileName;
    readonly newContent: string;
    readonly baseRevision: Revision;
    readonly reason: string;
  }): Promise<GovernanceWriteResult> {
    const anchor = input.workspaceId === null ? MASTER_SCOPE_ID : asWorkspaceId(input.workspaceId);
    if (!anchor) {
      return denied(`invalid workspace id (must be UUID): ${String(input.workspaceId)}`);
    }
    const scan = await applyScannerGate({
      content: input.newContent,
      host: this.host,
      confirmation: this.confirmation,
      auditDir: this.auditDir,
      config: this.scannerConfig,
      actor: "user",
      requestOverride: false,
      targetLabel: `forget-master:${input.fileName}`,
    });
    if (!scan.allowed) return denied(scan.error ?? "blocked by content scanner", scan.findings);
    const saved = this.buildProposal({
      workspaceId: anchor,
      kind: "forget-master",
      targetLayer: "master",
      targetFile: input.fileName,
      baseRevision: input.baseRevision,
      proposedContent: input.newContent,
      title: `forget(master): ${input.fileName}`,
      reason: input.reason,
      source: "user",
      evidenceStatus: "user-asserted",
      confidence: 1,
    });
    if (!saved.ok) return errored(saved.error ?? "proposal save failed");
    return {
      ok: true,
      outcome: "proposal-created",
      revision: null,
      proposalId: saved.proposalId,
      backupId: null,
      readBackVerified: false,
      durability: null,
      error: null,
      scannerFindings: scan.findings,
    };
  }

  // ── restore（工作项 5，AC-20 后半） ─────────────────────────────────

  listRestorableBackups(filter: {
    readonly layer?: "master" | "workspace";
    readonly workspaceId?: WorkspaceId;
  } = {}): BackupRecord[] {
    return this.backups.list(filter);
  }

  /**
   * restore：forget 的逆操作。从 backups/ 恢复＝一次携带 base revision 的
   * 普通写入（确认＋CAS，§9.3）；恢复前对当前内容再落一份备份，
   * 使 restore 本身也可逆。非交互 fail closed（ConfirmationPort）。
   */
  async restore(input: {
    readonly backupId: string;
    readonly baseRevision: Revision;
    readonly reason: string;
  }): Promise<GovernanceWriteResult> {
    const backup = this.backups.read(input.backupId);
    if (!backup) return denied(`backup not found: ${input.backupId}`);
    if (backup.hash !== sha256Hex(backup.content)) {
      return errored(`backup record hash mismatch: ${input.backupId}（refusing to restore corrupt backup）`);
    }

    const target: WriteTarget =
      backup.layer === "master"
        ? { layer: "master", file: backup.fileName as MasterFileName }
        : { layer: "workspace", file: backup.fileName as "MEMORY.md" | "DECISIONS.md" };
    const request: GovernedWriteRequest = {
      target,
      workspaceId: backup.workspaceId,
      content: backup.content,
      baseRevision: input.baseRevision,
      intent: { kind: "explicit-user-request", reason: input.reason },
      mutation: "overwrite",
      reason: input.reason,
      actor: "user",
    };
    const current = this.readCurrentContent(request);
    const diff = current === null ? null : diffLines(current, backup.content);
    const decision = await this.confirmation.confirm({
      action: "restore",
      title: `restore ${backup.layer}/${backup.fileName} from ${backup.backupId}`,
      detail:
        `备份创建于 ${backup.createdAt}（kind=${backup.kind}, 原 revision ${backup.revision}）\n` +
        `原因：${input.reason}`,
      diff,
    });
    if (decision.outcome !== "approved") {
      const reason = decision.outcome === "denied" ? decision.reason : "converted to proposal";
      return denied(`confirmation denied: ${reason}`);
    }

    const written = this.executeWrite(request, true, []);
    if (written.ok) {
      appendAuditLineSync(this.auditDir, {
        event: "restore",
        layer: backup.layer,
        workspaceId: backup.workspaceId,
        file: backup.fileName,
        backupId: backup.backupId,
        restoredHash: backup.hash,
        revision: written.revision,
      });
    }
    return written;
  }

  // ── export（工作项 11） ─────────────────────────────────────────────

  /**
   * export：目标路径 canonicalize＋确认；禁写中央根与全部已注册业务
   * 项目目录；非交互 fail closed。写出文件 0600。
   */
  async exportMemory(input: {
    readonly targetPath: string;
    readonly content: string;
    readonly reason: string;
  }): Promise<GovernanceWriteResult> {
    let canonicalTarget: string;
    try {
      const forbidden: Array<{ root: string; label: string }> = [
        { root: this.storageRoot, label: "central storage root" },
      ];
      if (this.registry) {
        const doc = this.registry.load();
        for (const [id, entry] of Object.entries(doc.workspaces)) {
          // 禁止根条目（历史误注册的家目录／文件系统根）resolver 已跳过失效
          //（§7.1 规则 3）——同样不得作为 export 禁写根，否则 stale 家目录
          // 条目会拒绝 home 下一切导出。真实 workspace 根照旧禁写。
          if (forbiddenWorkspaceRootReason(entry.canonicalPath, this.registry.env)) continue;
          forbidden.push({ root: entry.canonicalPath, label: `workspace ${id}` });
        }
      }
      canonicalTarget = assertOutsideRoots(input.targetPath, forbidden);
    } catch (error) {
      return denied(String(error));
    }

    const decision = await this.confirmation.confirm({
      action: "export",
      title: `export memory to ${canonicalTarget}`,
      detail: `目标（canonical）：${canonicalTarget}\n原因：${input.reason}\n字节数：${Buffer.byteLength(input.content)}`,
      diff: null,
    });
    if (decision.outcome !== "approved") {
      const reason = decision.outcome === "denied" ? decision.reason : "converted to proposal";
      return denied(`confirmation denied: ${reason}`);
    }

    try {
      const write = atomicWriteFileSync(canonicalTarget, input.content);
      appendAuditLineSync(this.auditDir, {
        event: "export",
        target: canonicalTarget,
        hash: write.sha256,
      });
      return {
        ok: true,
        outcome: "written",
        revision: null,
        proposalId: null,
        backupId: null,
        readBackVerified: true,
        durability: write.durability,
        error: null,
        scannerFindings: [],
      };
    } catch (error) {
      return errored(`export failed: ${String(error)}`);
    }
  }
}
