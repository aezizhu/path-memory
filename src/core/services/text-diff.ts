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
