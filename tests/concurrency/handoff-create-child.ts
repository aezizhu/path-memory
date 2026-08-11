/**
 * 并发创建子进程（handoff-concurrency.test.ts 专用）：
 * argv = [storageRoot, task]。创建固定 A→B 的 handoff 并输出
 * JSON {handoffId, deduplicated}。
 */
import { HandoffStore } from "../../src/collaboration/handoff-store.js";
import { makeEnvelope, WS_A, WS_B } from "../unit/handoff-fixtures.js";

const [storageRoot, task] = process.argv.slice(2);
if (!storageRoot || !task) {
  console.error("usage: handoff-create-child.ts <storageRoot> <task>");
  process.exit(2);
}

const store = new HandoffStore(storageRoot);
const envelope = makeEnvelope({ fromWorkspaceId: WS_A, toWorkspaceId: WS_B, task });
const created = store.create(envelope);
process.stdout.write(
  `${JSON.stringify({ handoffId: created.envelope.handoffId, deduplicated: created.deduplicated })}\n`,
);
