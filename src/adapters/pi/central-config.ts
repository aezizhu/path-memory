/**
 * 中央配置 `config.json`（02-架构方案 §13）。
 *
 * - 位于 storage root 内部，因此不含 storageRoot 字段（避免自指）；
 * - `lockMode` 由安装／doctor 写入，进程运行中只读（§9.1 单一锁权威）；
 * - 缺失＝按默认值运行（doctor 报告"defaults in effect"）；
 * - 损坏＝按默认值运行并标记 degraded 原因（绝不折叠为静默成功）。
 */
import fs from "node:fs";
import path from "node:path";
import type { ContextBudgetBytes } from "../../core/domain/memory-types.js";
import { DEFAULT_CONTEXT_BUDGET } from "../../core/domain/memory-types.js";
import { DEFAULT_PROPOSAL_TTL_DAYS } from "../../storage/markdown/proposal-store.js";

export type LockMode = "sqlite" | "dir";

export interface CentralConfig {
  readonly schemaVersion: number;
  readonly lockMode: LockMode;
  readonly workspaceResolution: string;
  readonly inheritance: string;
  readonly projectWrites: boolean;
  readonly localWritePolicy: string;
  readonly masterWritePolicy: string;
  readonly proposals: { readonly ttlDays: number };
  readonly contextBudgetBytes: ContextBudgetBytes;
}

export const DEFAULT_CENTRAL_CONFIG: CentralConfig = {
  schemaVersion: 1,
  lockMode: "sqlite",
  workspaceResolution: "registered-ancestor-git-cwd",
  inheritance: "live-overlay",
  projectWrites: false,
  localWritePolicy: "explicit-user-or-approved-proposal",
  masterWritePolicy: "always-confirm",
  proposals: { ttlDays: DEFAULT_PROPOSAL_TTL_DAYS },
  contextBudgetBytes: DEFAULT_CONTEXT_BUDGET,
};

export interface CentralConfigLoad {
  readonly config: CentralConfig;
  /** config.json 实际状态（doctor 报告用）。 */
  readonly state: "loaded" | "missing-defaults" | "corrupt-defaults";
  readonly error: string | null;
}

export function centralConfigPath(storageRoot: string): string {
  return path.join(storageRoot, "config.json");
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** 读取并消毒中央配置；未知字段忽略，非法字段回退默认值。 */
export function loadCentralConfig(storageRoot: string): CentralConfigLoad {
  let raw: string;
  try {
    raw = fs.readFileSync(centralConfigPath(storageRoot), "utf-8");
  } catch {
    return { config: DEFAULT_CENTRAL_CONFIG, state: "missing-defaults", error: null };
  }
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null) throw new Error("not an object");
    parsed = value as Record<string, unknown>;
  } catch (error) {
    return {
      config: DEFAULT_CENTRAL_CONFIG,
      state: "corrupt-defaults",
      error: `config.json corrupt: ${String(error)}`,
    };
  }
  const budget = (parsed.contextBudgetBytes ?? {}) as Record<string, unknown>;
  const proposals = (parsed.proposals ?? {}) as Record<string, unknown>;
  const config: CentralConfig = {
    schemaVersion: positiveInt(parsed.schemaVersion, 1),
    lockMode: parsed.lockMode === "dir" ? "dir" : "sqlite",
    workspaceResolution:
      typeof parsed.workspaceResolution === "string"
        ? parsed.workspaceResolution
        : DEFAULT_CENTRAL_CONFIG.workspaceResolution,
    inheritance:
      typeof parsed.inheritance === "string"
        ? parsed.inheritance
        : DEFAULT_CENTRAL_CONFIG.inheritance,
    projectWrites: parsed.projectWrites === true,
    localWritePolicy:
      typeof parsed.localWritePolicy === "string"
        ? parsed.localWritePolicy
        : DEFAULT_CENTRAL_CONFIG.localWritePolicy,
    masterWritePolicy:
      typeof parsed.masterWritePolicy === "string"
        ? parsed.masterWritePolicy
        : DEFAULT_CENTRAL_CONFIG.masterWritePolicy,
    proposals: { ttlDays: positiveInt(proposals.ttlDays, DEFAULT_PROPOSAL_TTL_DAYS) },
    contextBudgetBytes: {
      masterCore: positiveInt(budget.masterCore, DEFAULT_CONTEXT_BUDGET.masterCore),
      workspaceCore: positiveInt(budget.workspaceCore, DEFAULT_CONTEXT_BUDGET.workspaceCore),
      retrieved: positiveInt(budget.retrieved, DEFAULT_CONTEXT_BUDGET.retrieved),
    },
  };
  return { config, state: "loaded", error: null };
}

/** initialize 动作用：缺失时写默认 config.json（已存在零写入，幂等）。 */
export function ensureCentralConfig(storageRoot: string): CentralConfigLoad {
  const current = loadCentralConfig(storageRoot);
  if (current.state !== "missing-defaults") return current;
  const filePath = centralConfigPath(storageRoot);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `${JSON.stringify(DEFAULT_CENTRAL_CONFIG, null, 2)}\n`, {
    mode: 0o600,
  });
  return { config: DEFAULT_CENTRAL_CONFIG, state: "loaded", error: null };
}
