/**
 * `pi-hermes-memory` importer（§15.1 来源 2／3；Phase 8 工作项 2）。
 *
 * 文件模型（vendor/pi-hermes-memory）：agent root 下两个同级目录——
 * `pi-hermes-memory/`（global：MEMORY.md／USER.md／STANDING.md）与
 * `projects-memory/<project>/`（project：MEMORY.md＋skills/）。
 * 分类建议（§15.2）：
 * - global USER.md → Master USER.md；
 * - global STANDING.md（standing instructions＝长期偏好／通用原则）→ Master PRINCIPLES.md；
 * - global MEMORY.md → Master MEMORY.md（跨项目长期知识）；
 * - projects-memory/<project>/MEMORY.md → workspace(<project>) MEMORY.md；
 * - SQLite 库／WAL／SHM → skipped（工作项 8：索引从 Markdown 重建，
 *   不复制不可解释的 SQLite 状态）；
 * - skills/**（程序性技能，非记忆内容文件）→ skipped；
 * - 其余 Markdown → quarantine。
 */
import { listSourceFiles, isSqliteArtifact } from "./importer.js";
import type { ImporterScanResult, MemoryImporter } from "./importer.js";
import { scanWithClassifier } from "./scan-helpers.js";
import type { Classification } from "./scan-helpers.js";

export const HERMES_IMPORTER_ID = "pi-hermes-memory";

/** hermes 布局的两个同级目录名（架构方案 v1.7 实机核验）。 */
const GLOBAL_DIR = "pi-hermes-memory";
const PROJECTS_DIR = "projects-memory";

function classify(relativePath: string): Classification {
  if (isSqliteArtifact(relativePath)) {
    return { action: "skip", reason: "sqlite-state-not-copied（索引从 Markdown 重建）" };
  }
  const segments = relativePath.split("/");
  if (segments.includes("skills")) {
    return { action: "skip", reason: "skill-file（程序性技能，非记忆内容文件）" };
  }
  if (!relativePath.toLowerCase().endsWith(".md")) {
    return { action: "skip", reason: "non-markdown" };
  }
  if (relativePath === `${GLOBAL_DIR}/USER.md`) {
    return { action: "target", target: { kind: "master", fileName: "USER.md" } };
  }
  if (relativePath === `${GLOBAL_DIR}/STANDING.md`) {
    return { action: "target", target: { kind: "master", fileName: "PRINCIPLES.md" } };
  }
  if (relativePath === `${GLOBAL_DIR}/MEMORY.md`) {
    return { action: "target", target: { kind: "master", fileName: "MEMORY.md" } };
  }
  const projectMatch = /^projects-memory\/([^/]+)\/MEMORY\.md$/.exec(relativePath);
  if (projectMatch) {
    return {
      action: "target",
      target: { kind: "workspace", workspaceKey: projectMatch[1]!, fileName: "MEMORY.md" },
    };
  }
  return {
    action: "target",
    target: { kind: "quarantine", reason: `无法确认归属的 Markdown: ${relativePath}` },
  };
}

export class HermesMemoryImporter implements MemoryImporter {
  readonly id = HERMES_IMPORTER_ID;

  detect(sourceDir: string): boolean {
    return listSourceFiles(sourceDir).some(
      (rel) => rel.startsWith(`${GLOBAL_DIR}/`) || rel.startsWith(`${PROJECTS_DIR}/`),
    );
  }

  scan(sourceDir: string): ImporterScanResult {
    return scanWithClassifier(this.id, sourceDir, classify);
  }
}
