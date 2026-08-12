/**
 * S5 治理测试装配：临时沙箱存储根＋fake host 六 ports＋全套 store 与
 * GovernanceService。所有测试一律用系统临时目录，绝不触真实 ~/.pi/agent。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MasterStore } from "../../src/core/services/master-store.js";
import { WorkspaceStore } from "../../src/core/services/workspace-store.js";
import { GovernanceService } from "../../src/core/services/governance.js";
import { ProposalStore } from "../../src/storage/markdown/proposal-store.js";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { QuarantineStore } from "../../src/storage/quarantine.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import type { ScannerConfig } from "../../src/storage/markdown/content-scanner.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import type { HostMode } from "../../src/core/ports/index.js";
import { FakeHostContext, FakeConfirmation } from "./fake-host-adapter.js";

export interface GovernanceHarness {
  readonly root: string;
  readonly storageRoot: string;
  /** 已注册 workspace 的业务项目目录（export 禁写测试用）。 */
  readonly projectDir: string;
  readonly host: FakeHostContext;
  readonly confirmation: FakeConfirmation;
  readonly master: MasterStore;
  readonly workspace: WorkspaceStore;
  readonly proposals: ProposalStore;
  readonly registry: RegistryStore;
  readonly quarantine: QuarantineStore;
  readonly governance: GovernanceService;
  readonly id: WorkspaceId;
  cleanup(): void;
}

export function makeGovernanceHarness(options: {
  readonly mode?: HostMode;
  readonly confirmationScript?: Array<"approve" | "deny">;
  readonly nonInteractiveBehavior?: "deny" | "proposal";
  readonly scannerConfig?: ScannerConfig;
} = {}): GovernanceHarness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-governance-test-"));
  const storageRoot = path.join(root, "storage");
  const projectDir = path.join(root, "project-a");
  fs.mkdirSync(projectDir, { recursive: true });

  const host = new FakeHostContext({ mode: options.mode ?? "tui", cwd: projectDir });
  const confirmation = new FakeConfirmation(host, options.confirmationScript ?? []);
  if (options.nonInteractiveBehavior) {
    confirmation.nonInteractiveBehavior = options.nonInteractiveBehavior;
  }

  const registry = new RegistryStore(storageRoot, { lockWaitMs: 15_000 });
  const resolved = resolveWorkspaceOrThrow(registry, projectDir);
  const id = resolved.workspaceId;

  const master = new MasterStore(storageRoot, { lockWaitMs: 15_000 });
  const workspace = new WorkspaceStore(storageRoot, { lockWaitMs: 15_000 });
  const proposals = new ProposalStore(storageRoot);
  const quarantine = new QuarantineStore(storageRoot);
  master.ensureMaster();
  workspace.ensureWorkspace(id, {
    agentName: "agent-a",
    displayName: "Agent A",
    publicRole: "testing",
    state: "active",
  });

  const governance = new GovernanceService({
    storageRoot,
    host,
    confirmation,
    masterStore: master,
    workspaceStore: workspace,
    proposalStore: proposals,
    registryStore: registry,
    scannerConfig: options.scannerConfig,
  });

  return {
    root,
    storageRoot,
    projectDir,
    host,
    confirmation,
    master,
    workspace,
    proposals,
    registry,
    quarantine,
    governance,
    id,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** 审计事件计数（按事件名）。 */
export function countAuditEvents(storageRoot: string, event: string): number {
  const auditDir = path.join(storageRoot, "audit");
  if (!fs.existsSync(auditDir)) return 0;
  return fs
    .readdirSync(auditDir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) =>
      fs
        .readFileSync(path.join(auditDir, f), "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { event: string }).event),
    )
    .filter((e) => e === event).length;
}
