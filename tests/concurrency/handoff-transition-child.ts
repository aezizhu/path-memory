/**
 * 并发转换子进程（handoff-concurrency.test.ts 专用）：
 * argv = [storageRoot, handoffId, toStatus]。尝试一次状态转换，
 * 成功输出 ok，非法转换输出 illegal。
 */
import { HandoffStore, HandoffTransitionError } from "../../src/collaboration/handoff-store.js";
import type { HandoffStatus } from "../../src/core/domain/handoff.js";

const [storageRoot, handoffId, to] = process.argv.slice(2);
if (!storageRoot || !handoffId || !to) {
  console.error("usage: handoff-transition-child.ts <storageRoot> <handoffId> <toStatus>");
  process.exit(2);
}

const store = new HandoffStore(storageRoot);
try {
  store.transition(handoffId, to as HandoffStatus, {
    executor:
      to === "running"
        ? {
            pid: process.pid,
            host: "concurrency-test",
            startedAt: new Date().toISOString(),
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        : null,
  });
  process.stdout.write("ok\n");
} catch (error) {
  if (error instanceof HandoffTransitionError) {
    process.stdout.write("illegal\n");
  } else {
    console.error(String(error));
    process.exit(1);
  }
}
