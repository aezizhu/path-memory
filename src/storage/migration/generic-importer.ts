/**
 * generic Markdown memory directory importer（§15.1 来源 4；Phase 8 工作项 2）。
 *
 * 面向"用户指定的旧 memory 目录／备份目录"：只认少量约定文件名，
 * 其余 Markdown 一律建议 quarantine——通用目录里无法确认归属的内容
 * 绝不直接提升（§15.2 末条）。
 */
import path from "node:path";
import { isValidDailyDate } from "../markdown/memory-layout.js";
import { isSqliteArtifact, listSourceFiles } from "./importer.js";
import type { ImporterScanResult, MemoryImporter } from "./importer.js";
import { DEFAULT_WORKSPACE_KEY } from "./zhafron-importer.js";
import { scanWithClassifier } from "./scan-helpers.js";
import type { Classification } from "./scan-helpers.js";

export const GENERIC_IMPORTER_ID = "generic-markdown";

function classify(relativePath: string): Classification {
  if (isSqliteArtifact(relativePath)) {
    return { action: "skip", reason: "sqlite-state-not-copied（索引从 Markdown 重建）" };
  }
  if (!relativePath.toLowerCase().endsWith(".md")) {
    return { action: "skip", reason: "non-markdown" };
  }
  // 顶层约定文件名按 §15.2 给出建议；深层同名文件归属存疑 → quarantine。
  if (relativePath === "USER.md") {
    return { action: "target", target: { kind: "master", fileName: "USER.md" } };
  }
  if (relativePath === "PRINCIPLES.md") {
    return { action: "target", target: { kind: "master", fileName: "PRINCIPLES.md" } };
  }
  if (relativePath === "IDENTITY.md" || relativePath === "MEMORY.md" || relativePath === "DECISIONS.md") {
    return {
      action: "target",
      target: {
        kind: "workspace",
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        fileName: relativePath as "IDENTITY.md" | "MEMORY.md" | "DECISIONS.md",
      },
    };
  }
  const base = path.posix.basename(relativePath, ".md");
  const dir = path.posix.dirname(relativePath);
  if (isValidDailyDate(base) && (dir === "." || dir === "daily")) {
    return {
      action: "target",
      target: { kind: "workspace-daily", workspaceKey: DEFAULT_WORKSPACE_KEY, date: base },
    };
  }
  return {
    action: "target",
    target: { kind: "quarantine", reason: `无法确认归属的 Markdown: ${relativePath}` },
  };
}

export class GenericMarkdownImporter implements MemoryImporter {
  readonly id = GENERIC_IMPORTER_ID;

  detect(sourceDir: string): boolean {
    return listSourceFiles(sourceDir).some((rel) => rel.toLowerCase().endsWith(".md"));
  }

  scan(sourceDir: string): ImporterScanResult {
    return scanWithClassifier(this.id, sourceDir, classify);
  }
}
