/**
 * Handoff 测试共用夹具（Phase 7）：沙箱 storage、envelope 工厂、
 * 可控时钟。全部路径落 os.tmpdir，绝不触真实 ~/.pi/agent。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { HANDOFF_SCHEMA_VERSION } from "../../src/core/domain/handoff.js";
import type { HandoffEnvelope, HandoffStatus } from "../../src/core/domain/handoff.js";
import { computeIdempotencyKey } from "../../src/collaboration/handoff-service.js";
import { nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";

export function makeSandbox(prefix = "wsm-handoff-test-"): { root: string; storage: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { root, storage: path.join(root, "storage") };
}

/** 可控时钟（毫秒推进）。 */
export class FakeClock {
  constructor(private nowMs = Date.UTC(2026, 7, 11, 4, 0, 0)) {}
  readonly now = (): number => this.nowMs;
  advance(ms: number): void {
    this.nowMs += ms;
  }
}

export interface EnvelopeOverrides {
  readonly handoffId?: string;
  readonly parentId?: string | null;
  readonly depth?: number;
  readonly fromWorkspaceId?: string;
  readonly toWorkspaceId?: string;
  readonly task?: string;
  readonly successCriteria?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly status?: HandoffStatus;
  readonly createdAt?: string;
  readonly timeoutMs?: number;
}

export const WS_A = "11111111-1111-4111-8111-111111111111";
export const WS_B = "22222222-2222-4222-8222-222222222222";
export const WS_C = "33333333-3333-4333-8333-333333333333";

export function makeEnvelope(overrides: EnvelopeOverrides = {}): HandoffEnvelope {
  const from = overrides.fromWorkspaceId ?? WS_A;
  const to = overrides.toWorkspaceId ?? WS_B;
  const parentId = overrides.parentId ?? null;
  const handoffId = overrides.handoffId ?? randomUUID();
  // 缺省任务文本带 handoffId：避免夹具间意外命中 idempotency 去重窗口。
  const task = overrides.task ?? `run the checks (${handoffId})`;
  return {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    handoffId,
    parentId,
    depth: overrides.depth ?? 0,
    idempotencyKey: computeIdempotencyKey(from, to, parentId, task),
    fromWorkspaceId: from as never,
    toWorkspaceId: to as never,
    createdAt: overrides.createdAt ?? nowSingaporeIso(Date.now()),
    task,
    context: "minimal context",
    references: [],
    successCriteria: [...(overrides.successCriteria ?? ["checks pass"])],
    allowedTools: [...(overrides.allowedTools ?? ["read", "grep", "find", "ls"])],
    writeGrant: null,
    reportBack: { format: "summary", mustInclude: ["successCriteria 逐条判定", "证据引用"] },
    privacy: "private",
    timeoutMs: overrides.timeoutMs ?? 60_000,
    executor: null,
    status: overrides.status ?? "pending",
    statusReason: null,
    result: null,
  };
}
