/**
 * 架构守卫（AC-19／Phase 2 工作项 4；CC-1 扩展为宿主 SDK 矩阵）：
 * - src/core/**、src/storage/**、src/adapters/shared/** 不得 import 任何
 *   宿主 SDK（`@earendil-works`＝Pi、`@modelcontextprotocol`／
 *   `@anthropic-ai`＝CC）——host-neutral 层零宿主依赖；
 * - src/adapters/claude-code/** 不得 import `@earendil-works`（目录存在
 *   才检查：CC adapter 分阶段落地）；
 * - src/adapters/pi/** 不得 import `@modelcontextprotocol`／`@anthropic-ai`。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");

const PI_SDK = "@earendil-works";
const CC_SDKS = ["@modelcontextprotocol", "@anthropic-ai"] as const;

/** 守卫矩阵：目录 → 禁止的模块前缀；required=目录必须存在（空守卫报警）。 */
const GUARD_RULES: readonly {
  readonly dir: string;
  readonly forbidden: readonly string[];
  readonly required: boolean;
}[] = [
  { dir: "core", forbidden: [PI_SDK, ...CC_SDKS], required: true },
  { dir: "storage", forbidden: [PI_SDK, ...CC_SDKS], required: true },
  { dir: "adapters/shared", forbidden: [PI_SDK, ...CC_SDKS], required: true },
  // CC adapter 尚在分阶段落地：目录出现后即受守卫。
  { dir: "adapters/claude-code", forbidden: [PI_SDK], required: false },
  { dir: "adapters/pi", forbidden: [...CC_SDKS], required: true },
];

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

function findForbiddenImports(filePath: string, forbidden: readonly string[]): string[] {
  const content = fs.readFileSync(filePath, "utf-8");
  const hits: string[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const specifier = match[1]!;
      if (forbidden.some((prefix) => specifier.startsWith(prefix))) hits.push(specifier);
    }
  }
  return hits;
}

describe("architecture guard (AC-19)", () => {
  it("required guarded directories exist and contain sources", () => {
    for (const rule of GUARD_RULES) {
      if (!rule.required) continue;
      const files = collectTsFiles(path.join(SRC_ROOT, rule.dir));
      assert.ok(files.length > 0, `expected .ts sources under src/${rule.dir}/`);
    }
  });

  it("host-neutral layers never import host SDKs; adapters never import the other host", () => {
    const violations: string[] = [];
    for (const rule of GUARD_RULES) {
      const dirPath = path.join(SRC_ROOT, rule.dir);
      // 非必需目录（claude-code）存在才检查——空目录不是违规。
      if (!rule.required && !fs.existsSync(dirPath)) continue;
      for (const file of collectTsFiles(dirPath)) {
        for (const specifier of findForbiddenImports(file, rule.forbidden)) {
          violations.push(`${path.relative(SRC_ROOT, file)} -> ${specifier}`);
        }
      }
    }
    assert.deepEqual(violations, [], `宿主依赖泄入受守卫层：\n${violations.join("\n")}`);
  });

  it("the guard itself detects violations for every forbidden prefix (self-check)", () => {
    const tmp = path.join(SRC_ROOT, "..", "tests", "unit", ".guard-selfcheck.tmp.ts");
    fs.writeFileSync(
      tmp,
      [
        'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
        'import { Server } from "@modelcontextprotocol/sdk/server/index.js";',
        'import Anthropic from "@anthropic-ai/sdk";',
        "",
      ].join("\n"),
    );
    try {
      assert.deepEqual(findForbiddenImports(tmp, [PI_SDK, ...CC_SDKS]), [
        "@earendil-works/pi-coding-agent",
        "@modelcontextprotocol/sdk/server/index.js",
        "@anthropic-ai/sdk",
      ]);
      // 前缀过滤本身也要可证伪：只查 Pi SDK 时不得命中 CC SDK。
      assert.deepEqual(findForbiddenImports(tmp, [PI_SDK]), ["@earendil-works/pi-coding-agent"]);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
});
