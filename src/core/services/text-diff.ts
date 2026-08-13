/**
 * 行级 diff（03-完整开发计划 Phase 5 工作项 4：Master promote 必须
 * 展示 diff 后确认）。
 *
 * 经典 LCS 动态规划（记忆文件体量小，O(n·m) 足够）；输出 unified 风格
 * 的 -/+ 行文本，供确认 UI 直接展示。零依赖，纯函数。
 */

export function diffLines(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = a[i:] 与 b[j:] 的最长公共子序列长度
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]!}`);
      i += 1;
      j += 1;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push(`- ${a[i]!}`);
      i += 1;
    } else {
      out.push(`+ ${b[j]!}`);
      j += 1;
    }
  }
  while (i < n) {
    out.push(`- ${a[i]!}`);
    i += 1;
  }
  while (j < m) {
    out.push(`+ ${b[j]!}`);
    j += 1;
  }
  return out.join("\n");
}

/** diff 是否含实际变更行。 */
export function hasChanges(diff: string): boolean {
  return diff.split("\n").some((line) => line.startsWith("- ") || line.startsWith("+ "));
}

export interface DiffSummaryOptions {
  /** 摘要中最多保留的变更行数（超出以省略提示收尾）。 */
  readonly maxChangedLines?: number;
  /** 摘要总字节上限（防溢出不可滚动的确认控件）。 */
  readonly maxBytes?: number;
}

/**
 * 紧凑 diff 摘要——供不可滚动的确认控件内联显示（§6.10）。
 *
 * 背景：宿主确认控件（Pi `ctx.ui.confirm` / Claude Code 权限弹窗）不可滚动、
 * 高度受限。完整 diff 走对话流，但控件弹出会抢焦点，用户往往无法回滚查看，
 * 只能盲选。故在控件内放一份"足够决策"的摘要:净增删行数 + 前若干条实际变更
 * 行，双上限（行数＋字节）严格有界,绝不塞入可能被截断的整块 diff。
 *
 * 仅保留变更行（`+ `／`- `），跳过上下文行（`  `）——决策者要看的是"改了什么"。
 */
export function summarizeDiff(diff: string, options: DiffSummaryOptions = {}): string {
  const maxLines = options.maxChangedLines ?? 12;
  const maxBytes = options.maxBytes ?? 1200;
  const lines = diff.split("\n");
  const changed = lines.filter((l) => l.startsWith("+ ") || l.startsWith("- "));
  const added = changed.filter((l) => l.startsWith("+ ")).length;
  const removed = changed.filter((l) => l.startsWith("- ")).length;
  const header = `变更摘要：+${added} 行 / -${removed} 行`;
  if (changed.length === 0) return `${header}（无内容变更）`;

  const kept: string[] = [];
  let bytes = Buffer.byteLength(header);
  let shown = 0;
  for (const line of changed) {
    if (shown >= maxLines) break;
    const add = Buffer.byteLength(`\n${line}`);
    if (bytes + add > maxBytes) break;
    kept.push(line);
    bytes += add;
    shown += 1;
  }
  const omitted = changed.length - kept.length;
  const parts = [header, ...kept];
  if (omitted > 0) {
    parts.push(`…（另有 ${omitted} 行变更，完整 diff 见上方对话）`);
  }
  return parts.join("\n");
}
