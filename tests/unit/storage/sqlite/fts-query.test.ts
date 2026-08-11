/**
 * fts-query 单测（本仓新增）。
 *
 * 上游 pi-hermes-memory 对 fts-query.ts 无独立测试文件——其覆盖内嵌于
 * sqlite-memory-store.test.ts / session-search.test.ts（依赖本仓未移植的
 * store 模块）。此处为移植后的纯函数补齐直接覆盖，并用真实 FTS5 表
 * 验证 normalize/fallback 产物可被 SQLite 实际解析。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  hasExplicitFts5Operator,
  normalizeFts5Query,
  buildFallbackFts5Query,
  normalizeNaturalLanguageFts5Query,
  buildNaturalLanguageFallbackQuery,
  isFts5QueryError,
} from "../../../../src/storage/sqlite/fts-query.js";

describe("fts-query", () => {
  describe("hasExplicitFts5Operator", () => {
    it("detects uppercase operators", () => {
      assert.equal(hasExplicitFts5Operator("foo AND bar"), true);
      assert.equal(hasExplicitFts5Operator("foo NEAR bar"), true);
    });

    it("ignores lowercase connector words", () => {
      assert.equal(hasExplicitFts5Operator("foo and bar"), false);
      assert.equal(hasExplicitFts5Operator("plain query"), false);
    });
  });

  describe("normalizeFts5Query", () => {
    it("quotes plain terms for implicit AND", () => {
      assert.equal(normalizeFts5Query("deploy board"), '"deploy" "board"');
    });

    it("drops lowercase connector stopwords", () => {
      assert.equal(normalizeFts5Query("cats and dogs"), '"cats" "dogs"');
    });

    it("preserves quoted phrases", () => {
      assert.equal(normalizeFts5Query('"exact phrase" extra'), '"exact phrase" "extra"');
    });

    it("passes explicit operator queries through raw", () => {
      assert.equal(normalizeFts5Query("foo OR bar"), "foo OR bar");
    });

    it("escapes embedded double quotes", () => {
      assert.equal(normalizeFts5Query('say"hi'), '"say""hi"');
    });

    it("returns empty string for blank input", () => {
      assert.equal(normalizeFts5Query("   "), "");
    });
  });

  describe("buildFallbackFts5Query", () => {
    it("builds OR fallback for multi-term natural language", () => {
      assert.equal(buildFallbackFts5Query("deploy board"), '"deploy" OR "board"');
    });

    it("returns null for single term or operator queries", () => {
      assert.equal(buildFallbackFts5Query("deploy"), null);
      assert.equal(buildFallbackFts5Query("foo AND bar"), null);
      assert.equal(buildFallbackFts5Query(""), null);
    });
  });

  describe("natural-language recovery variants", () => {
    it("quotes terms even when uppercase operator words present", () => {
      assert.equal(
        normalizeNaturalLanguageFts5Query("DO NOT USE FIND"),
        '"DO" "USE" "FIND"',
      );
      assert.equal(
        buildNaturalLanguageFallbackQuery("DO NOT USE FIND"),
        '"DO" OR "USE" OR "FIND"',
      );
    });

    it("returns null fallback for single-term input", () => {
      assert.equal(buildNaturalLanguageFallbackQuery("solo"), null);
    });
  });

  describe("isFts5QueryError", () => {
    it("matches fts5 syntax errors only", () => {
      assert.equal(isFts5QueryError(new Error("fts5: syntax error near ...")), true);
      assert.equal(isFts5QueryError(new Error("unterminated string")), true);
      assert.equal(isFts5QueryError(new Error("disk I/O error")), false);
      assert.equal(isFts5QueryError("not an error"), false);
    });
  });

  describe("against a real FTS5 table", () => {
    it("normalized output parses and matches; raw operator form can fail then recover", () => {
      const db = new Database(":memory:");
      db.exec("CREATE VIRTUAL TABLE docs USING fts5(body)");
      db.prepare("INSERT INTO docs(body) VALUES (?)").run("do not use find on this board");
      db.prepare("INSERT INTO docs(body) VALUES (?)").run("unrelated content");

      const rows = db
        .prepare("SELECT body FROM docs WHERE docs MATCH ?")
        .all(normalizeFts5Query("use board"));
      assert.equal(rows.length, 1);

      // 大写操作词 raw 直传：NOT 后缺右操作数 → FTS5 语法错误 → 自然语言重试成功
      const raw = normalizeFts5Query("DO NOT");
      assert.equal(raw, "DO NOT");
      let caught: unknown = null;
      try {
        db.prepare("SELECT body FROM docs WHERE docs MATCH ?").all(raw);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught !== null && isFts5QueryError(caught));
      const retried = db
        .prepare("SELECT body FROM docs WHERE docs MATCH ?")
        .all(normalizeNaturalLanguageFts5Query("DO NOT"));
      assert.equal(retried.length, 1);
      db.close();
    });
  });
});
