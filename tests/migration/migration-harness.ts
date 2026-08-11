/**
 * S8 迁移测试装配。铁律：fixtures 全为合成样本（tests/fixtures/migration），
 * 绝不读取真实旧记忆三路径；测试把 fixtures 复制进系统临时目录后再操作，
 * 仓库内样本保持只读。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const FIXTURES_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "migration",
);

export interface MigrationHarness {
  readonly root: string;
  /** 迁移写入目标 storage root（初始不存在——零写入断言用）。 */
  readonly storageRoot: string;
  /** fixtures 的临时副本（drift 测试可安全改动）。 */
  readonly zhafronDir: string;
  readonly hermesDir: string;
  readonly genericDir: string;
  cleanup(): void;
}

function copyTree(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true });
}

export function makeMigrationHarness(): MigrationHarness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-migration-test-"));
  const zhafronDir = path.join(root, "sources", "zhafron");
  const hermesDir = path.join(root, "sources", "hermes");
  const genericDir = path.join(root, "sources", "generic");
  copyTree(path.join(FIXTURES_ROOT, "zhafron-sample"), zhafronDir);
  copyTree(path.join(FIXTURES_ROOT, "hermes-sample"), hermesDir);
  copyTree(path.join(FIXTURES_ROOT, "generic-sample"), genericDir);
  return {
    root,
    storageRoot: path.join(root, "storage"),
    zhafronDir,
    hermesDir,
    genericDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** 目录整树快照：相对路径 → sha256（零写入／来源完整断言用）。 */
export function snapshotTree(dir: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  const walk = (current: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        const digest = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        snapshot.set(rel, digest);
      }
    }
  };
  walk(dir, "");
  return snapshot;
}

export function assertSameTree(
  before: Map<string, string>,
  after: Map<string, string>,
): string | null {
  if (before.size !== after.size) {
    return `file count changed: ${before.size} → ${after.size}`;
  }
  for (const [rel, hash] of before) {
    if (after.get(rel) !== hash) return `changed: ${rel}`;
  }
  return null;
}
