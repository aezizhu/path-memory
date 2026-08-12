/**
 * Registry 测试助手：resolveAndRegister 返回 union
 * （ResolvedWorkspace | NoWorkspaceResolution，§7.1 禁止根规则）后，
 * 期望"必然解析为真实 workspace"的测试统一走本收窄助手——
 * 意外命中 no-workspace 时立即断言失败，而非静默换语义。
 */
import assert from "node:assert/strict";
import type { RegistryStore } from "../../src/storage/registry/registry-store.js";
import type { ResolvedWorkspace } from "../../src/core/domain/registry-types.js";

export function resolveWorkspaceOrThrow(store: RegistryStore, cwd: string): ResolvedWorkspace {
  const resolved = store.resolveAndRegister(cwd);
  assert.equal(resolved.kind, "workspace", `expected workspace resolution for ${cwd}`);
  if (resolved.kind !== "workspace") throw new Error("unreachable");
  return resolved;
}
