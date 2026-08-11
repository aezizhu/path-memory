/**
 * 反驳实验：broker.execute() 的 maxParallel 是否可被并发 execute 突破。
 * maxParallel=1，两个 accepted envelope，executor.spawn 在 await 点挂起，
 * 并发调用 execute()——若两者都进入 running，则 finding 成立（配额被突破）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RegistryStore } from "/Users/aezi/Desktop/Pi工作区记忆系统/source/src/storage/registry/registry-store.js";
import { HandoffStore } from "/Users/aezi/Desktop/Pi工作区记忆系统/source/src/collaboration/handoff-store.js";
import { HandoffBroker } from "/Users/aezi/Desktop/Pi工作区记忆系统/source/src/collaboration/broker.js";
import { DEFAULT_COLLABORATION_CONFIG } from "/Users/aezi/Desktop/Pi工作区记忆系统/source/src/collaboration/collab-config.js";
import type {
  AgentExecutionEvent,
  AgentExecutionHandle,
  AgentExecutorPort,
  AgentSpawnSpec,
} from "/Users/aezi/Desktop/Pi工作区记忆系统/source/src/core/ports/agent-executor-port.js";
import { makeEnvelope } from "/Users/aezi/Desktop/Pi工作区记忆系统/source/tests/unit/handoff-fixtures.js";

async function main(): Promise<void> {
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-race-"));
const storage = path.join(root, "storage");
const wsA = path.join(root, "projects", "A");
const wsB = path.join(root, "projects", "B");
fs.mkdirSync(wsA, { recursive: true });
fs.mkdirSync(wsB, { recursive: true });
const registry = new RegistryStore(storage);
const idA = registry.resolveAndRegister(wsA).workspaceId;
const idB = registry.resolveAndRegister(wsB).workspaceId;
const config = { ...DEFAULT_COLLABORATION_CONFIG, maxParallel: 1, leaseTtlMs: 5_000 };
const store = new HandoffStore(storage, { config });

// spawn 挂在 await 点，直到两个 spawn 都到达后同时放行（模拟并发窗口）。
let arrived = 0;
let releaseAll: () => void = () => {};
const gate = new Promise<void>((r) => (releaseAll = r));
class GateExecutor implements AgentExecutorPort {
  async spawn(_spec: AgentSpawnSpec): Promise<AgentExecutionHandle> {
    arrived += 1;
    if (arrived >= 2) releaseAll();
    await gate; // 两个 execute() 都已通过 countRunning 检查后才返回
    async function* events(): AsyncGenerator<AgentExecutionEvent> {
      // 让出事件循环，保证两个 execute 都完成 accepted→running 后再退出
      await new Promise((r) => setTimeout(r, 300));
      yield { type: "exit", exitCode: 1 };
    }
    return { pid: 4242, events: events(), kill: async () => {} };
  }
}

function accepted(): string {
  const e = makeEnvelope({
    fromWorkspaceId: idA,
    toWorkspaceId: idB,
    successCriteria: ["x"],
    timeoutMs: 10_000,
  });
  store.create(e);
  store.transition(e.handoffId, "accepted");
  return e.handoffId;
}

const h1 = accepted();
const h2 = accepted();
const broker = new HandoffBroker({
  storageRoot: storage,
  store,
  config,
  executor: new GateExecutor(),
  loadRegistry: () => registry.load(),
  resolverEnv: registry.env,
});

let peakRunning = 0;
const probe = setInterval(() => {
  peakRunning = Math.max(peakRunning, store.countRunning());
}, 20);

const results = await Promise.allSettled([broker.execute(h1), broker.execute(h2)]);
clearInterval(probe);

console.log("maxParallel =", config.maxParallel);
console.log("peak running observed =", peakRunning);
for (const [i, r] of results.entries()) {
  console.log(
    `execute#${i + 1}:`,
    r.status === "fulfilled" ? `终态 ${r.value.status}(${r.value.statusReason})` : `rejected ${String(r.reason)}`,
  );
}
if (peakRunning > config.maxParallel) {
  console.log(`RACE CONFIRMED: 并发 running 峰值 ${peakRunning} > maxParallel ${config.maxParallel}（§10.5 配额被突破）`);
  process.exit(0);
} else {
  console.log("race not reproduced: 配额未被突破（finding 被反驳）");
  process.exit(1);
}
}
void main();
