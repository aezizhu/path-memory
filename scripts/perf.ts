/**
 * test:perf——NFR-03 启动性能基线（03-完整开发计划 §7／Phase 9）。
 *
 * 测量对象：session_start＋before_agent_start 的**本地处理**耗时（不含
 * 模型调用）——与生产扩展逐事件同构：
 * - session_start ≙ WorkspaceMemoryRuntime.create（resolver→store
 *   validation→statusSnapshot；生产每次 session_start 重建 runtime，§12）；
 * - before_agent_start ≙ overlayForTurn（分层加载＋检索＋组装＋预算执法）。
 *
 * 采样定义（各 ≥100 次）：
 * - cold：每样本使用模板中央存储的全新拷贝，且被测 workspace **未注册**
 *   ——覆盖首次进入目录的完整路径（注册＋首建索引＋首个 overlay）；
 * - warm：workspace 已注册、存储已预热，每样本重建 runtime（对应真实
 *   世界的"再次启动 session"）。
 *
 * 判定：cold/warm P95 均须 ≤150ms；实测数据落
 * evidence/S9-perf.json＋evidence/S9-perf.txt。任何超预算 → 退出码 1。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MasterStore } from "../src/core/services/master-store.js";
import { RegistryStore } from "../src/storage/registry/registry-store.js";
import { WorkspaceMemoryRuntime } from "../src/adapters/pi/runtime.js";
import type { ConfirmationPort, HostContextPort } from "../src/core/ports/index.js";
import { nowSingaporeIso } from "../src/storage/registry/atomic-file.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(HERE, "..");
const SANDBOX = path.join(SOURCE_ROOT, "tmp", "sandbox-s9-perf");
const TEMPLATE = path.join(SANDBOX, "template-store");
const WORKING = path.join(SANDBOX, "working-store");
const WS_DIR = path.join(SANDBOX, "ws-perf");
const EVIDENCE_DIR = path.join(SOURCE_ROOT, "evidence");
const BUDGET_MS = 150;
const SAMPLES = 100;

const REAL_AGENT_DIR = path.resolve(os.homedir(), ".pi", "agent");

function host(cwd: string): HostContextPort {
  return {
    cwd,
    hasUI: false,
    mode: "print",
    isProjectTrusted: () => true,
    sessionId: null,
    getEnv: (name: string) => process.env[name],
  };
}

const denyAll: ConfirmationPort = {
  confirm: async () => ({ outcome: "denied", reason: "perf harness（无用户交互）" }),
};

/** 代表性内容体量：Master ~3KB＋workspace ~7KB＋3 天 daily。 */
function seedTemplate(): void {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  fs.mkdirSync(TEMPLATE, { recursive: true });
  fs.mkdirSync(WS_DIR, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: WS_DIR });
  fs.writeFileSync(path.join(WS_DIR, "README.md"), "perf workspace\n");

  const master = new MasterStore(TEMPLATE);
  master.ensureMaster();
  const load = master.load();
  if (!load.ok) throw new Error(`master load failed: ${load.error}`);
  const paragraph = (tag: string): string =>
    Array.from({ length: 20 }, (_, i) => `- ${tag} 基线条目 ${i}：跨工作区一致遵守的原则性内容，用于逼近真实体量。`).join("\n");
  const write = master.write({
    fileName: "MEMORY.md",
    content: `# Master Memory\n\n${paragraph("master")}\n`,
    baseRevision: load.value.manifest.revision,
    reason: "perf 基线 seeding",
  });
  if (!write.ok) throw new Error(`master seed failed: ${write.error}`);

  // 一个"其他 workspace"占位（让 Registry 非空，逼近真实解析成本）。
  const otherWs = path.join(SANDBOX, "ws-other");
  fs.mkdirSync(otherWs, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: otherWs });
  const registry = new RegistryStore(TEMPLATE);
  const other = registry.resolveAndRegister(otherWs);
  if (other.kind !== "workspace") throw new Error("perf sandbox resolved to no-workspace");
  const otherDir = path.join(TEMPLATE, "workspaces", other.workspaceId);
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, "MEMORY.md"), "# other\n- 其他工作区内容\n");
}

/** warm 模板：在 cold 模板之上把被测 workspace 注册并填充内容。 */
function seedWarmContent(storeRoot: string): void {
  const registry = new RegistryStore(storeRoot);
  const resolved = registry.resolveAndRegister(WS_DIR);
  if (resolved.kind !== "workspace") throw new Error("perf sandbox resolved to no-workspace");
  const wsDir = path.join(storeRoot, "workspaces", resolved.workspaceId);
  fs.mkdirSync(path.join(wsDir, "daily"), { recursive: true });
  const bulk = (tag: string, n: number): string =>
    Array.from({ length: n }, (_, i) => `- ${tag} 长期记忆条目 ${i}：部署路径、命令别名、结论与教训记录，体量逼近真实使用。`).join("\n");
  fs.writeFileSync(path.join(wsDir, "MEMORY.md"), `# Memory\n\n${bulk("workspace", 60)}\n`);
  fs.writeFileSync(path.join(wsDir, "DECISIONS.md"), `# Decisions\n\n${bulk("decision", 25)}\n`);
  for (const day of ["2026-08-09", "2026-08-10", "2026-08-11"]) {
    fs.writeFileSync(path.join(wsDir, "daily", `${day}.md`), `# ${day}\n\n${bulk("daily", 10)}\n`);
  }
}

function copyStore(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
}

/** 一次「session_start＋before_agent_start」本地处理（同步路径，不含模型）。 */
function measureOnce(storeRoot: string): number {
  const startedAt = process.hrtime.bigint();
  const runtime = WorkspaceMemoryRuntime.create({
    storageRoot: storeRoot,
    cwd: WS_DIR,
    host: host(WS_DIR),
    confirmation: denyAll,
  });
  runtime.statusSnapshot();
  const overlay = runtime.overlayForTurn("请回顾部署路径与命令别名，索引 检索 条目", { isSessionStart: true });
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  if (!runtime.available || overlay.text.length === 0) {
    throw new Error(`perf 样本无效：available=${runtime.available} overlayBytes=${overlay.text.length}`);
  }
  return elapsedMs;
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function stats(samples: number[]): { p50: number; p95: number; min: number; max: number; mean: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: samples.reduce((sum, v) => sum + v, 0) / samples.length,
  };
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

function main(): void {
  if (path.resolve(SANDBOX).startsWith(REAL_AGENT_DIR)) {
    throw new Error("perf 沙箱绝不允许位于真实 ~/.pi/agent 下");
  }
  seedTemplate();

  // cold：每样本全新存储拷贝＋workspace 未注册（首次进入完整路径）。
  const cold: number[] = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    copyStore(TEMPLATE, WORKING);
    cold.push(measureOnce(WORKING));
  }

  // warm：workspace 已注册＋内容就位，重复重建 runtime（再次启动 session）。
  copyStore(TEMPLATE, WORKING);
  seedWarmContent(WORKING);
  measureOnce(WORKING); // 预热一次（首建派生索引不计入 warm 样本）。
  const warm: number[] = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    warm.push(measureOnce(WORKING));
  }

  const coldStats = stats(cold);
  const warmStats = stats(warm);
  const pass = coldStats.p95 <= BUDGET_MS && warmStats.p95 <= BUDGET_MS;

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const report = {
    nfr: "NFR-03",
    budgetMs: BUDGET_MS,
    at: nowSingaporeIso(),
    host: { platform: process.platform, arch: process.arch, node: process.version, cpus: os.cpus()[0]?.model ?? "unknown" },
    methodology:
      "session_start≙WorkspaceMemoryRuntime.create＋statusSnapshot；before_agent_start≙overlayForTurn（含检索＋预算执法）。" +
      "cold=每样本全新中央存储拷贝且 workspace 未注册（首次进入完整路径）；warm=已注册已预热存储、每样本重建 runtime。不含任何模型调用。",
    samplesPerGroup: SAMPLES,
    cold: { p50: round(coldStats.p50), p95: round(coldStats.p95), min: round(coldStats.min), max: round(coldStats.max), mean: round(coldStats.mean) },
    warm: { p50: round(warmStats.p50), p95: round(warmStats.p95), min: round(warmStats.min), max: round(warmStats.max), mean: round(warmStats.mean) },
    verdict: pass ? "PASS" : "FAIL",
  };
  fs.writeFileSync(path.join(EVIDENCE_DIR, "S9-perf.json"), `${JSON.stringify(report, null, 2)}\n`);
  const lines = [
    "# S9 test:perf（NFR-03 启动 P95 ≤150ms，本地处理基线，不含模型调用）",
    `采样时间（Asia/Singapore）: ${report.at}`,
    `环境: ${report.host.platform}/${report.host.arch} node ${report.host.node}（${report.host.cpus}）`,
    `方法: ${report.methodology}`,
    `样本量: cold=${SAMPLES}, warm=${SAMPLES}`,
    "",
    `cold: P50=${report.cold.p50}ms P95=${report.cold.p95}ms min=${report.cold.min}ms max=${report.cold.max}ms mean=${report.cold.mean}ms`,
    `warm: P50=${report.warm.p50}ms P95=${report.warm.p95}ms min=${report.warm.min}ms max=${report.warm.max}ms mean=${report.warm.mean}ms`,
    "",
    `预算: P95 ≤ ${BUDGET_MS}ms（cold 与 warm 均须满足）`,
    `判定: ${report.verdict}`,
  ];
  fs.writeFileSync(path.join(EVIDENCE_DIR, "S9-perf.txt"), `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  if (!pass) process.exit(1);
}

main();
