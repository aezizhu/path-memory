/**
 * 10 并发注册压测的子进程入口（非 .test.ts，不被 runner 收集）。
 * 用法：node --import tsx registry-register-child.ts <storageRoot> <targetDir>
 * 输出：解析到的 workspace UUID（stdout 单行）。
 */
import { RegistryStore } from "../../src/storage/registry/registry-store.js";

const [storageRoot, target] = process.argv.slice(2);
if (!storageRoot || !target) {
  console.error("usage: registry-register-child <storageRoot> <targetDir>");
  process.exit(2);
}
const store = new RegistryStore(storageRoot, { lockWaitMs: 60_000 });
const resolved = store.resolveAndRegister(target);
if (resolved.kind !== "workspace") {
  console.error(`unexpected no-workspace resolution for ${target}`);
  process.exit(3);
}
process.stdout.write(`${resolved.workspaceId}\n`);
