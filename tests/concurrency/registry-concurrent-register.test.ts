/**
 * Phase 3 必测边界：10 个并发注册进程（真 node 子进程压测）。
 * 全部进程对同一新路径 resolveAndRegister，必须收敛为单一 UUID、
 * 无 lost update（每进程恰好一次写事务 → revision ＝ 进程数）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";

const CHILD_PATH = fileURLToPath(new URL("./registry-register-child.ts", import.meta.url));
const PROCESS_COUNT = 10;

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runChild(storageRoot: string, target: string): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD_PATH, storageRoot, target], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("registry 并发注册（10 进程）", () => {
  it("同一新路径并发注册收敛为单一 UUID，revision 无 lost update", { timeout: 110_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-concurrent-test-"));
    try {
      const storage = path.join(root, "storage");
      const target = path.join(root, "並發 target 项目");
      fs.mkdirSync(target);

      const results = await Promise.all(
        Array.from({ length: PROCESS_COUNT }, () => runChild(storage, target)),
      );
      for (const result of results) {
        assert.equal(result.code, 0, `child failed: ${result.stderr}`);
      }
      const uuids = results.map((r) => r.stdout.trim());
      assert.equal(new Set(uuids).size, 1, `UUID 未收敛: ${JSON.stringify(uuids)}`);
      assert.match(uuids[0]!, /^[0-9a-f-]{36}$/);

      const store = new RegistryStore(storage, { lockWaitMs: 15_000 });
      const doc = store.load();
      const ids = Object.keys(doc.workspaces);
      assert.deepEqual(ids, [uuids[0]]);
      // 每进程恰好一次写事务（1 注册＋9 触达）；缺一即 lost update。
      assert.equal(doc.revision, PROCESS_COUNT);
      // 公开投影与真相源同锁期重建，revision 一致。
      const projection = store.loadPublicAgents();
      assert.ok(projection);
      assert.equal(projection!.registryRevision, doc.revision);
      assert.equal(projection!.agents.length, 1);
      // workspace 骨架恰好一份。
      assert.deepEqual(fs.readdirSync(store.layout.workspacesDir), [uuids[0]]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
