/**
 * importer 共用的只读扫描骨架：逐文件分类回调 → SourceEntry／skipped。
 * 分类逻辑归各 importer；本文件只负责读文件、算 hash、组装条目。
 */
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "../registry/atomic-file.js";
import { listSourceFiles, makeEntryId } from "./importer.js";
import type {
  ImporterScanResult,
  MigrationTarget,
  SkippedSourceFile,
  SourceEntry,
} from "./importer.js";

/** 分类结果：target＝进 inventory；skip＝记 skipped（附原因）。 */
export type Classification =
  | { readonly action: "target"; readonly target: MigrationTarget }
  | { readonly action: "skip"; readonly reason: string };

export function scanWithClassifier(
  importerId: string,
  sourceDir: string,
  classify: (relativePath: string) => Classification,
): ImporterScanResult {
  const root = path.resolve(sourceDir);
  const entries: SourceEntry[] = [];
  const skipped: SkippedSourceFile[] = [];
  for (const relativePath of listSourceFiles(root)) {
    const decision = classify(relativePath);
    if (decision.action === "skip") {
      skipped.push({ relativePath, reason: decision.reason });
      continue;
    }
    const filePath = path.join(root, ...relativePath.split("/"));
    let raw: Buffer;
    try {
      raw = fs.readFileSync(filePath);
    } catch (error) {
      // 读取失败不折叠成空内容（§6.6 同口径）：记 skipped 并携带错误。
      skipped.push({ relativePath, reason: `unreadable: ${String(error)}` });
      continue;
    }
    entries.push({
      entryId: makeEntryId(importerId, relativePath),
      importerId,
      sourceDir: root,
      relativePath,
      bytes: raw.byteLength,
      hash: sha256Hex(raw),
      suggestedTarget: decision.target,
    });
  }
  return { entries, skipped };
}
