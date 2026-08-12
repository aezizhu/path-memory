/**
 * gate token 单测（CC-3 Exit Gate：签发/消费/TTL/单次/原子并发）。
 *
 * - canonicalJson：键序无关、数组保序、undefined 折叠——hook 与 MCP 两端
 *   对同一调用参数必须得到同一 hash；
 * - 签发：0600、路径＝sha256(session_id＋canonicalJson(tool_input))；
 * - 消费：单次使用（第二次 no-token）、输入失配不消费、过期即拒并清理；
 * - 原子并发：多进程同时消费同一 token，恰好一个成功（rename-then-read）；
 * - 清扫：过期/损坏/认领残留按上限删除。
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  CC_GATE_TTL_MS,
  canonicalJson,
  ccGatesDir,
  consumeGateToken,
  gateInputHash,
  gateTokenPath,
  issueGateToken,
  sweepExpiredGateTokens,
} from "../../src/adapters/claude-code/gate-token.js";
import { SOURCE_ROOT, assertDistBuilt } from "./cc-harness.js";

function tmpRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `path-memory-gate-${label}-`));
}

const INPUT: Record<string, unknown> = {
  action: "write",
  layer: "master",
  file: "MEMORY.md",
  content: "line",
  reason: "test",
};

describe("canonicalJson", () => {
  it("is key-order independent and array-order preserving", () => {
    const a = canonicalJson({ b: 2, a: 1, nested: { y: [1, 2, { k: "v" }], x: null } });
    const b = canonicalJson({ nested: { x: null, y: [1, 2, { k: "v" }] }, a: 1, b: 2 });
    assert.equal(a, b);
    assert.notEqual(canonicalJson({ y: [1, 2] }), canonicalJson({ y: [2, 1] }), "arrays keep order");
  });

  it("folds undefined like JSON.stringify (dropped keys, null in arrays)", () => {
    assert.equal(canonicalJson({ a: 1, gone: undefined }), canonicalJson({ a: 1 }));
    assert.equal(canonicalJson([1, undefined, 2]), "[1,null,2]");
  });

  it("hash differs across sessions and inputs", () => {
    const root = tmpRoot("hash");
    assert.notEqual(
      gateTokenPath(root, "sess-a", INPUT),
      gateTokenPath(root, "sess-b", INPUT),
      "session id participates in the key",
    );
    assert.notEqual(gateInputHash(INPUT), gateInputHash({ ...INPUT, content: "other" }));
  });
});

describe("issue + consume", () => {
  it("issues a 0600 token at the canonical path and consumes it exactly once", () => {
    const root = tmpRoot("roundtrip");
    const token = issueGateToken(root, "sess-1", INPUT, "write-master");
    const file = gateTokenPath(root, "sess-1", INPUT);
    assert.ok(fs.existsSync(file), "token file exists");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "token is 0600");
    assert.equal(token.inputHash, gateInputHash(INPUT));
    assert.equal(token.action, "write-master");

    const first = consumeGateToken(root, INPUT);
    assert.equal(first.consumed, true);
    assert.equal(fs.existsSync(file), false, "single-use: file gone after claim");
    const second = consumeGateToken(root, INPUT);
    assert.deepEqual(second, { consumed: false, reason: "no-token" });
  });

  it("does not consume tokens for a different input (hash recheck)", () => {
    const root = tmpRoot("mismatch");
    issueGateToken(root, "sess-1", INPUT, "write-master");
    const other = consumeGateToken(root, { ...INPUT, content: "tampered" });
    assert.deepEqual(other, { consumed: false, reason: "no-token" });
    // 原 token 未被误消费。
    assert.equal(consumeGateToken(root, INPUT).consumed, true);
  });

  it("rejects and removes expired tokens", () => {
    const root = tmpRoot("ttl");
    const issuedAt = Date.now() - CC_GATE_TTL_MS - 1_000;
    issueGateToken(root, "sess-1", INPUT, "write-master", issuedAt);
    const result = consumeGateToken(root, INPUT);
    assert.deepEqual(result, { consumed: false, reason: "expired" });
    assert.equal(fs.existsSync(gateTokenPath(root, "sess-1", INPUT)), false, "expired token removed");
  });

  it("missing gates dir is a clean no-token", () => {
    assert.deepEqual(consumeGateToken(tmpRoot("empty"), INPUT), {
      consumed: false,
      reason: "no-token",
    });
  });
});

describe("sweep", () => {
  it("removes expired and corrupt entries within the bounded cap", () => {
    const root = tmpRoot("sweep");
    const old = Date.now() - CC_GATE_TTL_MS - 60_000;
    issueGateToken(root, "stale-1", { ...INPUT, n: 1 }, "write-master", old);
    issueGateToken(root, "stale-2", { ...INPUT, n: 2 }, "write-master", old);
    issueGateToken(root, "fresh", { ...INPUT, n: 3 }, "write-master");
    // 损坏文件与认领残留：内容不可信 → 按 mtime 超龄删除。
    const corrupt = path.join(ccGatesDir(root), "corrupt.json");
    const claim = path.join(ccGatesDir(root), ".claim-leftover");
    fs.writeFileSync(corrupt, "{not json", { mode: 0o600 });
    fs.writeFileSync(claim, "x", { mode: 0o600 });
    const oldSec = old / 1000;
    fs.utimesSync(corrupt, oldSec, oldSec);
    fs.utimesSync(claim, oldSec, oldSec);

    assert.equal(sweepExpiredGateTokens(root, { maxDeletes: 2 }), 2, "bounded delete cap");
    assert.equal(sweepExpiredGateTokens(root), 2, "remaining expired/corrupt swept");
    assert.equal(consumeGateToken(root, { ...INPUT, n: 3 }).consumed, true, "fresh survives sweep");
  });

  it("sweep on a missing dir is a no-op", () => {
    assert.equal(sweepExpiredGateTokens(path.join(os.tmpdir(), "path-memory-gate-nonexistent")), 0);
  });
});

describe("atomic concurrent consumption (rename-then-read)", () => {
  before(() => assertDistBuilt());

  it("exactly one of N concurrent processes wins the claim", async () => {
    const root = tmpRoot("race");
    issueGateToken(root, "sess-race", INPUT, "write-master");

    const distModule = pathToFileURL(
      path.join(SOURCE_ROOT, "dist", "src", "adapters", "claude-code", "gate-token.js"),
    ).href;
    const runner = path.join(root, "consume-runner.mjs");
    fs.writeFileSync(
      runner,
      [
        `import { consumeGateToken } from ${JSON.stringify(distModule)};`,
        "const [root, inputJson] = process.argv.slice(2);",
        "process.stdout.write(JSON.stringify(consumeGateToken(root, JSON.parse(inputJson))));",
      ].join("\n"),
      { mode: 0o600 },
    );

    const attempts = 6;
    const results = await Promise.all(
      Array.from({ length: attempts }, () => {
        return new Promise<{ consumed: boolean }>((resolve, reject) => {
          const child = spawn(process.execPath, [runner, root, JSON.stringify(INPUT)], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => (stdout += String(chunk)));
          child.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) reject(new Error(`runner exit ${code}: ${stderr}`));
            else resolve(JSON.parse(stdout) as { consumed: boolean });
          });
        });
      }),
    );

    const winners = results.filter((r) => r.consumed).length;
    assert.equal(winners, 1, `exactly one winner (got ${winners} of ${attempts})`);
    assert.equal(fs.existsSync(gateTokenPath(root, "sess-race", INPUT)), false);
  });
});
