/**
 * `@zhafron/pi-memory` importer（§15.1 来源 1；Phase 8 工作项 2）。
 *
 * 文件模型：单一 memoryDir 下 `IDENTITY.md`／`MEMORY.md`／`USER.md`＋
 * `daily/YYYY-MM-DD.md`。分类建议（§15.2）：
 * - USER.md → Master USER.md（跨项目稳定用户资料）；
 * - IDENTITY.md → workspace IDENTITY.md（项目角色）；
 * - MEMORY.md → workspace MEMORY.md（项目事实）；
 * - daily/<合法日期>.md → 对应 workspace daily；
 * - 其余 Markdown → quarantine（归属无法确认，不直接提升）；
 * - 非 Markdown → skipped。
 *
 * 该插件是全局单店（架构方案 §1 现状），无项目维度——workspace 建议
 * 统一挂 DEFAULT_WORKSPACE_KEY，由用户确认映射到真实 workspace。
 */
import { isValidDailyDate } from "../markdown/memory-layout.js";
import type { ImporterScanResult, MemoryImporter } from "./importer.js";
import { isSqliteArtifact, listSourceFiles } from "./importer.js";
import { scanWithClassifier } from "./scan-helpers.js";
import type { Classification } from "./scan-helpers.js";

export const ZHAFRON_IMPORTER_ID = "zhafron-pi-memory";

/** 单店来源的默认 workspace 逻辑名（确认映射时由用户落定）。 */
export const DEFAULT_WORKSPACE_KEY = "default";

const KNOWN_FILES = new Set(["IDENTITY.md", "MEMORY.md", "USER.md"]);

function classify(relativePath: string): Classification {
  if (isSqliteArtifact(relativePath)) {
    return { action: "skip", reason: "sqlite-state-not-copied（索引从 Markdown 重建）" };
  }
  if (!relativePath.toLowerCase().endsWith(".md")) {
    return { action: "skip", reason: "non-markdown" };
  }
  if (relativePath === "USER.md") {
    return { action: "target", target: { kind: "master", fileName: "USER.md" } };
  }
  if (relativePath === "IDENTITY.md") {
    return {
      action: "target",
      target: { kind: "workspace", workspaceKey: DEFAULT_WORKSPACE_KEY, fileName: "IDENTITY.md" },
    };
  }
  if (relativePath === "MEMORY.md") {
    return {
      action: "target",
      target: { kind: "workspace", workspaceKey: DEFAULT_WORKSPACE_KEY, fileName: "MEMORY.md" },
    };
  }
  const dailyMatch = /^daily\/(.+)\.md$/.exec(relativePath);
  if (dailyMatch) {
    const date = dailyMatch[1]!;
    if (isValidDailyDate(date)) {
      return {
        action: "target",
        target: { kind: "workspace-daily", workspaceKey: DEFAULT_WORKSPACE_KEY, date },
      };
    }
    return {
      action: "target",
      target: { kind: "quarantine", reason: `daily 文件名不是合法日期: ${relativePath}` },
    };
  }
  return {
    action: "target",
    target: { kind: "quarantine", reason: `无法确认归属的 Markdown: ${relativePath}` },
  };
}

export class ZhafronPiMemoryImporter implements MemoryImporter {
  readonly id = ZHAFRON_IMPORTER_ID;

  detect(sourceDir: string): boolean {
    const files = new Set(listSourceFiles(sourceDir));
    if ([...KNOWN_FILES].some((name) => files.has(name))) return true;
    return [...files].some((rel) => rel.startsWith("daily/") && rel.endsWith(".md"));
  }

  scan(sourceDir: string): ImporterScanResult {
    return scanWithClassifier(this.id, sourceDir, classify);
  }
}
