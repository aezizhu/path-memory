/**
 * reportBack／result 校验（02-架构方案 §10.2／§10.3 第 3 层，
 * 03-完整开发计划 Phase 7 工作项 9／13）。
 *
 * 子进程退出码 0 且 result 通过本校验 → completed；退出码 0 但 result
 * 缺失或未通过 → failed(report-invalid)，校验差异作为证据（§10.6）。
 * 原始 NDJSON 仅存目标 workspace 私有诊断附件，不进入 result。
 */
import { nowSingaporeIso } from "../storage/registry/atomic-file.js";
import type {
  HandoffCriterionVerdict,
  HandoffEnvelope,
  HandoffResult,
  HandoffUsage,
} from "../core/domain/handoff.js";

/** 子进程最终消息中应包含的结构化回传块。 */
export interface ReportCandidate {
  readonly summary: string;
  readonly verdicts: readonly HandoffCriterionVerdict[];
}

/**
 * 从子进程消息文本中抽取回传 JSON：优先最后一个 ```json fenced block，
 * 其次整段可解析 JSON。找不到返回 null（→ report-invalid）。
 */
export function extractReportCandidate(messages: readonly string[]): unknown | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = messages[i]!;
    const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)];
    for (let j = fences.length - 1; j >= 0; j--) {
      try {
        return JSON.parse(fences[j]![1]!);
      } catch {
        // 尝试更早的 fence。
      }
    }
    const trimmed = text.trim();
    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        // 继续向前找。
      }
    }
  }
  return null;
}

export type ReportValidation =
  | { readonly ok: true; readonly result: HandoffResult }
  | { readonly ok: false; readonly diffs: readonly string[] };

/**
 * result 固定 schema 校验（§10.2）：结论摘要非空、successCriteria 逐条
 * 判定齐全（criterion 精确对应）、每条判定携带非空证据引用。
 * reportBack.mustInclude 的两项契约（逐条判定＋证据引用）由此结构化执法。
 */
export function validateReportBack(
  envelope: HandoffEnvelope,
  candidate: unknown,
  context: { readonly exitCode: number | null; readonly usage: HandoffUsage | null; readonly epochMs?: number },
): ReportValidation {
  const diffs: string[] = [];
  if (typeof candidate !== "object" || candidate === null) {
    return { ok: false, diffs: ["result 缺失：子进程最终消息未包含可解析的回传 JSON"] };
  }
  const report = candidate as Partial<ReportCandidate> & { verdicts?: unknown };
  if (typeof report.summary !== "string" || report.summary.trim().length === 0) {
    diffs.push("summary 缺失或为空（reportBack.format=summary 要求结论摘要）");
  }
  const verdicts: HandoffCriterionVerdict[] = [];
  if (!Array.isArray(report.verdicts)) {
    diffs.push("verdicts 缺失：必须对 successCriteria 逐条判定");
  } else {
    for (const [index, raw] of (report.verdicts as unknown[]).entries()) {
      const v = raw as Partial<HandoffCriterionVerdict> | null;
      if (
        typeof v !== "object" ||
        v === null ||
        typeof v.criterion !== "string" ||
        typeof v.met !== "boolean" ||
        typeof v.evidence !== "string" ||
        v.evidence.trim().length === 0
      ) {
        diffs.push(`verdicts[${index}] 结构非法（需 criterion:string、met:boolean、evidence:非空 string）`);
        continue;
      }
      verdicts.push({ criterion: v.criterion, met: v.met, evidence: v.evidence });
    }
    for (const criterion of envelope.successCriteria) {
      if (!verdicts.some((v) => v.criterion === criterion)) {
        diffs.push(`successCriteria 未判定：「${criterion}」（mustInclude: successCriteria 逐条判定）`);
      }
    }
  }
  if (diffs.length > 0) return { ok: false, diffs };
  return {
    ok: true,
    result: {
      summary: (report.summary as string).trim(),
      verdicts,
      exitCode: context.exitCode,
      usage: context.usage,
      completedAt: nowSingaporeIso(context.epochMs ?? Date.now()),
    },
  };
}
