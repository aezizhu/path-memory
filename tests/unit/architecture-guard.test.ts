/**
 * 架构守卫（AC-19／Phase 2 工作项 4）：
 * src/core/** 与 src/storage/** 不得 import 任何 `@earendil-works` 包——
 * Pi 依赖只允许存在于 src/adapters/pi/。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const GUARDED_DIRS = ["core", "storage"];
const FORBIDDEN = "@earendil-works";

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

/** 匹配 import／export ... from、动态 import()、require() 的模块说明符。 */
const SPECIFIER_PATTERNS = [
  /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']/g,
  /import\s*\(\s*["']([^"']+)["']\s*\)/g,
  /require\s*\(\s*["']([^"']+)["']\s*\)/g,
  /import\s*["']([^"']+)["']/g, // side-effect import
];

function findForbiddenImports(filePath: string): string[] {
  const content = fs.readFileSync(filePath, "utf-8");
  const hits: string[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const specifier = match[1]!;
      if (specifier.startsWith(FORBIDDEN)) hits.push(specifier);
    }
  }
  return hits;
}

describe("architecture guard (AC-19)", () => {
  it("core and storage sources exist to be guarded", () => {
    for (const dir of GUARDED_DIRS) {
      const files = collectTsFiles(path.join(SRC_ROOT, dir));
      assert.ok(files.length > 0, `expected .ts sources under src/${dir}/`);
    }
  });

  it("src/core/** and src/storage/** never import @earendil-works", () => {
    const violations: string[] = [];
    for (const dir of GUARDED_DIRS) {
      for (const file of collectTsFiles(path.join(SRC_ROOT, dir))) {
        for (const specifier of findForbiddenImports(file)) {
          violations.push(`${path.relative(SRC_ROOT, file)} -> ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, [], `Pi 依赖泄入核心：\n${violations.join("\n")}`);
  });

  it("the guard itself detects a violation (self-check)", () => {
    const tmp = path.join(SRC_ROOT, "..", "tests", "unit", ".guard-selfcheck.tmp.ts");
    fs.writeFileSync(
      tmp,
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\n',
    );
    try {
      assert.deepEqual(findForbiddenImports(tmp), ["@earendil-works/pi-coding-agent"]);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
});
