/**
 * 孤儿回收测试的"来源进程"（handoff-concurrency.test.ts 专用）：
 * argv = [storageRoot, leaseMs]。创建 envelope → accepted → running
 * （executor＝本进程 PID、短 lease），输出 handoffId 后长眠，
 * 等待被测试 SIGKILL——模拟执行中 kill 父进程。
 */
import os from "node:os";
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { makeEnvelope, WS_A, WS_B } from "../unit/handoff-fixtures.js";

const [storageRoot, leaseMsRaw] = process.argv.slice(2);
if (!storageRoot) {
  console.error("usage: handoff-orphan-parent.ts <storageRoot> [leaseMs]");
  process.exit(2);
}
const leaseMs = Number.parseInt(leaseMsRaw ?? "1500", 10);

const store = new HandoffStore(storageRoot);
const envelope = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B });
store.create(envelope);
store.transition(envelope.handoffId, "accepted");
store.transition(envelope.handoffId, "running", {
  executor: {
    pid: process.pid,
    host: os.hostname(),
    startedAt: nowSingaporeIso(),
    leaseExpiresAt: nowSingaporeIso(Date.now() + leaseMs),
  },
});
process.stdout.write(`${envelope.handoffId}\n`);
// 长眠等待 SIGKILL（不续 lease——模拟 broker 进程死亡）。
setInterval(() => {}, 10_000);
