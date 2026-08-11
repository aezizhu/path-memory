/**
 * 通用迁移 importer interface（02-架构方案 §15，03-完整开发计划 Phase 8 工作项 1）。
 *
 * importer 按显式输入目录工作，不绑定任何具体业务路径（§15.1）；
 * scan 严格只读（dry-run 零写入的前提），返回逐文件 inventory 条目：
 * 来源、hash、分类建议（§15.2）。无法确认归属的内容建议 quarantine，
 * 绝不直接提升。SQLite 等不可解释状态不进入 entries——索引一律从
 * Markdown 重建（Phase 8 工作项 8），此类文件记入 skipped 并注明原因。
 */
import fs from "node:fs";
import path from "node:path";
import type { MasterFileName } from "../../core/domain/master-memory.js";
import type { WorkspaceFileName } from "../../core/domain/workspace-memory.js";

/**
 * 单条 inventory 条目的目标建议（§15.2 分类）。
 * workspace 目标用 workspaceKey（importer 视角的逻辑名，如 hermes 的
 * project 名）；真实 workspaceId 由用户确认映射（§15.3 第 2 步）后落定。
 */
export type MigrationTarget =
  | { readonly kind: "master"; readonly fileName: MasterFileName }
  | {
      readonly kind: "workspace";
      readonly workspaceKey: string;
      readonly fileName: WorkspaceFileName;
    }
  | {
      readonly kind: "workspace-daily";
      readonly workspaceKey: string;
      /** `YYYY-MM-DD`。 */
      readonly date: string;
    }
  | { readonly kind: "quarantine"; readonly reason: string };

/** 逐文件 inventory 条目（来源＋hash＋分类建议，§15.3 第 1 步）。 */
export interface SourceEntry {
  /** 稳定 ID：`<importerId>:<relativePath>`（同输入重复扫描恒等）。 */
  readonly entryId: string;
  readonly importerId: string;
  /** 来源根目录（绝对路径）。 */
  readonly sourceDir: string;
  /** 相对 sourceDir 的 POSIX 风格路径。 */
  readonly relativePath: string;
  readonly bytes: number;
  /** `sha256:...`（内容 hash；apply 时重读校验，来源漂移即拒绝）。 */
  readonly hash: string;
  readonly suggestedTarget: MigrationTarget;
}

/** 被跳过的来源文件（记录原因，inventory 中可见，不静默丢弃）。 */
export interface SkippedSourceFile {
  readonly relativePath: string;
  readonly reason: string;
}

export interface ImporterScanResult {
  readonly entries: readonly SourceEntry[];
  readonly skipped: readonly SkippedSourceFile[];
}

/** Phase 8 工作项 1：importer interface（探测＋只读扫描）。 */
export interface MemoryImporter {
  readonly id: string;
  /** 只读探测：目录是否像本 importer 的来源格式。 */
  detect(sourceDir: string): boolean;
  /** 只读扫描，生成 inventory 条目；任何写操作都是缺陷。 */
  scan(sourceDir: string): ImporterScanResult;
}

/**
 * 递归列出 sourceDir 下全部普通文件（相对 POSIX 路径，字典序）。
 * 符号链接不追（与 permissions.walk 同口径：不受管对象，§11.2）。
 */
export function listSourceFiles(sourceDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        found.push(rel);
      }
    }
  };
  walk(path.resolve(sourceDir), "");
  return found.sort();
}

/** SQLite 主库／WAL／SHM／lock 文件判定（索引从 Markdown 重建，不复制）。 */
export function isSqliteArtifact(relativePath: string): boolean {
  const base = path.posix.basename(relativePath).toLowerCase();
  return (
    base.endsWith(".db") ||
    base.endsWith(".sqlite") ||
    base.endsWith(".db-wal") ||
    base.endsWith(".db-shm") ||
    base.endsWith(".sqlite-wal") ||
    base.endsWith(".sqlite-shm")
  );
}

export function makeEntryId(importerId: string, relativePath: string): string {
  return `${importerId}:${relativePath}`;
}
