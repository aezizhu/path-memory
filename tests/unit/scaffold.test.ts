/** Phase 1 脚手架冒烟测试：包入口可加载、native 依赖可用。 */
import { test } from "node:test";
import assert from "node:assert/strict";

test("package entry exports PACKAGE_NAME", async () => {
  const mod = await import("../../src/index.js");
  assert.equal(mod.PACKAGE_NAME, "pi-workspace-memory");
});

test("better-sqlite3 native module loads and runs SQL", async () => {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(":memory:");
  const row = db.prepare("select 1 + 1 as v").get() as { v: number };
  assert.equal(row.v, 2);
  db.close();
});
