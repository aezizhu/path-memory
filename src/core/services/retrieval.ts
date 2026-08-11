/**
 * Retrieval Service（02-架构方案 §6.7，01-需求文档 FR-10）。
 *
 * MVP 顺序（不使用云 embedding，未来 BM25 也不得改变隔离与权限模型）：
 * 1. 核心文件固定加载（composer 负责，受字节预算限制）；
 * 2. 当前 prompt 做关键词／标题／标签匹配；
 * 3. 搜索 workspace memory、decisions 和近期 daily（文档由 store 提供，
 *    本服务保持纯函数，无文件系统访问）；
 * 4. 仅返回前 N 条，带文件、行号、时间和层级；
 * 5. 用户可显式扩大搜索范围（调 limit／文档集）。
 */
import type { RetrievedMemoryItem, SearchableDocument } from "../domain/memory-types.js";

export interface RetrievalOptions {
  /** 返回条数上限（§6.7 第 4 步）。 */
  readonly limit?: number;
  /** 单条摘录字节上限。 */
  readonly maxExcerptBytes?: number;
}

const DEFAULT_LIMIT = 5;
const DEFAULT_EXCERPT_BYTES = 512;

/**
 * 查询分词：ASCII 词（≥2 字符，小写）＋ CJK bigram。
 * 纯确定性；无停用词表（MVP 保持简单可预测）。
 */
export function tokenizeQuery(query: string): string[] {
  const tokens = new Set<string>();
  for (const match of query.toLowerCase().matchAll(/[a-z0-9_./-]{2,}/g)) {
    tokens.add(match[0]);
  }
  const cjk = query.match(/[一-鿿㐀-䶿]+/g) ?? [];
  for (const run of cjk) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens].sort();
}

/** 按字节上限截断（UTF-8 安全：宁短勿断字符）。 */
function clipByBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, "utf-8") > maxBytes - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/**
 * 关键词／标题／标签匹配检索（纯函数、确定性）。
 * 评分：token 出现次数；标题行（`#` 开头）×3；`#tag` 标签精确命中 ×2。
 * 排序：score 降序 → file 升序 → line 升序（同分确定性 tie-break）。
 */
export function retrieveRelevant(
  query: string,
  documents: readonly SearchableDocument[],
  options: RetrievalOptions = {},
): RetrievedMemoryItem[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const limit = options.limit ?? DEFAULT_LIMIT;
  const maxExcerptBytes = options.maxExcerptBytes ?? DEFAULT_EXCERPT_BYTES;

  const hits: RetrievedMemoryItem[] = [];
  for (const doc of documents) {
    const lines = doc.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed === "") continue;
      const lower = trimmed.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        let idx = lower.indexOf(token);
        while (idx !== -1) {
          score += 1;
          // 标签精确命中（`#tag` 形式）加权。
          if (idx > 0 && lower[idx - 1] === "#") score += 2;
          idx = lower.indexOf(token, idx + token.length);
        }
      }
      if (score === 0) continue;
      if (trimmed.startsWith("#")) score *= 3; // 标题行加权（§6.7 标题匹配）
      hits.push({
        layer: doc.layer,
        file: doc.file,
        line: i + 1,
        date: doc.date,
        excerpt: clipByBytes(trimmed, maxExcerptBytes),
        score,
        untrusted: doc.untrusted,
      });
    }
  }

  hits.sort(
    (a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line,
  );
  return hits.slice(0, limit);
}
