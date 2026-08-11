/**
 * 结构化记忆条目（03-完整开发计划 Phase 5 工作项 6：来源、confidence、
 * evidence status 与 supersession）。
 *
 * 条目以 markdown 正文＋单行 HTML 注释元数据落盘（Markdown 仍是唯一
 * 真相源、人类可读；元数据行机器可解析）：
 *
 * ```markdown
 * - 部署统一走 systemd-run
 *   <!-- wsm-meta {"id":"e-1","source":"user",...} -->
 * ```
 *
 * supersession 语义：新事实取代旧事实时，旧条目不删除——标注
 * supersededBy 后保留（可恢复、可审计），新条目携带 supersedes 指回。
 */
import type { EvidenceStatus, ProposalSource } from "../domain/memory-proposal.js";

export interface MemoryEntryMeta {
  readonly id: string;
  readonly source: ProposalSource;
  /** 0–1；用户直接指示记为 1。 */
  readonly confidence: number;
  readonly evidenceStatus: EvidenceStatus;
  readonly createdAt: string;
  /** 本条目取代的旧条目 id；无则 null。 */
  readonly supersedes: string | null;
  /** 本条目已被哪条取代；null＝现行有效。 */
  readonly supersededBy: string | null;
}

export interface MemoryEntry {
  readonly meta: MemoryEntryMeta;
  readonly text: string;
}

const META_LINE_PATTERN = /^\s*<!--\s*wsm-meta\s+(\{.*\})\s*-->\s*$/;

/** 模型生成内容的固定标注（§6.8：模型自主写入必须标注"模型生成、未验证"）。 */
export const MODEL_GENERATED_ANNOTATION = "<!-- 模型生成、未验证 (model-generated, unverified) -->";

export function formatMemoryEntry(text: string, meta: MemoryEntryMeta): string {
  const body = text
    .split("\n")
    .map((line, i) => (i === 0 ? `- ${line}` : `  ${line}`))
    .join("\n");
  return `${body}\n  <!-- wsm-meta ${JSON.stringify(meta)} -->`;
}

function parseMetaLine(line: string): MemoryEntryMeta | null {
  const match = META_LINE_PATTERN.exec(line);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]!) as MemoryEntryMeta;
    if (typeof parsed !== "object" || parsed === null || typeof parsed.id !== "string") return null;
    return {
      id: parsed.id,
      source: parsed.source,
      confidence: parsed.confidence,
      evidenceStatus: parsed.evidenceStatus,
      createdAt: parsed.createdAt,
      supersedes: parsed.supersedes ?? null,
      supersededBy: parsed.supersededBy ?? null,
    };
  } catch {
    return null;
  }
}

/** 解析全部结构化条目（非条目文本忽略；容忍手写内容混排）。 */
export function parseMemoryEntries(content: string): MemoryEntry[] {
  const lines = content.split("\n");
  const entries: MemoryEntry[] = [];
  let pendingText: string[] = [];
  for (const line of lines) {
    const meta = parseMetaLine(line);
    if (meta) {
      const text = pendingText
        .map((l) => l.replace(/^- /, "").replace(/^ {2}/, ""))
        .join("\n")
        .trim();
      entries.push({ meta, text });
      pendingText = [];
      continue;
    }
    if (line.startsWith("- ")) {
      pendingText = [line];
    } else if (pendingText.length > 0) {
      pendingText.push(line);
    }
  }
  return entries;
}

/**
 * supersession：把 oldId 条目标注为被 newEntry 取代（旧条目保留），
 * 并在文末追加新条目。oldId 不存在时原样追加新条目（无可取代项）。
 */
export function applySupersession(
  content: string,
  oldId: string | null,
  newText: string,
  newMeta: Omit<MemoryEntryMeta, "supersedes" | "supersededBy">,
): string {
  let updated = content;
  let actuallySuperseded: string | null = null;
  if (oldId !== null) {
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const meta = parseMetaLine(lines[i]!);
      if (meta && meta.id === oldId && meta.supersededBy === null) {
        const patched: MemoryEntryMeta = { ...meta, supersededBy: newMeta.id };
        lines[i] = `  <!-- wsm-meta ${JSON.stringify(patched)} -->`;
        actuallySuperseded = oldId;
        break;
      }
    }
    updated = lines.join("\n");
  }
  const entry = formatMemoryEntry(newText, {
    ...newMeta,
    supersedes: actuallySuperseded,
    supersededBy: null,
  });
  const separator = updated.length === 0 || updated.endsWith("\n") ? "" : "\n";
  return `${updated}${separator}${entry}\n`;
}

/** 现行有效条目（未被取代）。 */
export function activeEntries(content: string): MemoryEntry[] {
  return parseMemoryEntries(content).filter((e) => e.meta.supersededBy === null);
}
