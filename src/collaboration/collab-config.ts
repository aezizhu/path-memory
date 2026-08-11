/**
 * 协作（handoff）配置（02-架构方案 §13 `collaboration` 段）。
 *
 * 与 adapters/pi/central-config.ts 平行：同一 `config.json`，本模块只
 * 读取并消毒 `collaboration` 段——协作面归 Phase 7（S7）所有，避免
 * 跨阶段改写中央配置加载器。缺失／损坏一律回退默认值（§13）。
 */
import fs from "node:fs";
import path from "node:path";

export interface CollaborationConfig {
  readonly enabled: boolean;
  /** 默认只读工具集（§10.3；写工具必须经 writeGrant 显式授权）。 */
  readonly defaultTools: readonly string[];
  /** 嵌套深度上限：新 handoff depth ≥ maxDepth 即拒绝（§10.5）。 */
  readonly maxDepth: number;
  /** 中央并发上限（锁内执法，§10.5）。 */
  readonly maxParallel: number;
  readonly maxTasksPerCall: number;
  /** 单个 handoff 执行超时（默认 30 分钟，§10.5）。 */
  readonly timeoutMs: number;
  /** pending／accepted TTL（默认 72 小时 → cancelled(expired)，§10.5）。 */
  readonly pendingTtlHours: number;
  /** terminal envelope 保留期（默认 30 天，§11.5）。 */
  readonly terminalRetentionDays: number;
  /** idempotencyKey 去重时间窗（默认 10 分钟，§10.5）。 */
  readonly idempotencyWindowMs: number;
  /** executor lease 有效期（孤儿回收判定基准，§10.5）。 */
  readonly leaseTtlMs: number;
  /** SIGTERM 后的有限等待，超时 SIGKILL（§10.5）。 */
  readonly killGraceMs: number;
  /** writeGrant TTL（一次性写授权凭据，§10.3）。 */
  readonly writeGrantTtlMs: number;
}

export const DEFAULT_COLLABORATION_CONFIG: CollaborationConfig = {
  enabled: true,
  defaultTools: ["read", "grep", "find", "ls"],
  maxDepth: 1,
  maxParallel: 4,
  maxTasksPerCall: 8,
  timeoutMs: 1_800_000,
  pendingTtlHours: 72,
  terminalRetentionDays: 30,
  idempotencyWindowMs: 600_000,
  leaseTtlMs: 60_000,
  killGraceMs: 5_000,
  writeGrantTtlMs: 3_600_000,
};

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** 读取 `config.json` 的 collaboration 段；缺失／损坏回退默认值。 */
export function loadCollaborationConfig(storageRoot: string): CollaborationConfig {
  let parsed: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(path.join(storageRoot, "config.json"), "utf-8");
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null) return DEFAULT_COLLABORATION_CONFIG;
    parsed = value as Record<string, unknown>;
  } catch {
    return DEFAULT_COLLABORATION_CONFIG;
  }
  const collab = parsed.collaboration;
  if (typeof collab !== "object" || collab === null) return DEFAULT_COLLABORATION_CONFIG;
  const c = collab as Record<string, unknown>;
  const d = DEFAULT_COLLABORATION_CONFIG;
  return {
    enabled: c.enabled !== false,
    defaultTools:
      Array.isArray(c.defaultTools) && c.defaultTools.every((t) => typeof t === "string")
        ? (c.defaultTools as string[])
        : d.defaultTools,
    maxDepth: positiveInt(c.maxDepth, d.maxDepth),
    maxParallel: positiveInt(c.maxParallel, d.maxParallel),
    maxTasksPerCall: positiveInt(c.maxTasksPerCall, d.maxTasksPerCall),
    timeoutMs: positiveInt(c.timeoutMs, d.timeoutMs),
    pendingTtlHours: positiveInt(c.pendingTtlHours, d.pendingTtlHours),
    terminalRetentionDays: positiveInt(c.terminalRetentionDays, d.terminalRetentionDays),
    idempotencyWindowMs: positiveInt(c.idempotencyWindowMs, d.idempotencyWindowMs),
    leaseTtlMs: positiveInt(c.leaseTtlMs, d.leaseTtlMs),
    killGraceMs: positiveInt(c.killGraceMs, d.killGraceMs),
    writeGrantTtlMs: positiveInt(c.writeGrantTtlMs, d.writeGrantTtlMs),
  };
}
