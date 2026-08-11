/**
 * 同步等待式锁获取（§9.1 锁语义：等待有上限，超时明确报错）。
 *
 * AtomicLockCoordinator 是 try-acquire 语义；本模块为 Master／Workspace
 * store 提供与 Registry 层相同的重试策略（registry-store.ts 内为私有实现，
 * S4 不改动 S3 文件，故独立成模块）。
 */
import { AtomicLockCoordinator } from "../locks/atomic-lock-coordinator.js";
import type { AtomicLockLease } from "../locks/atomic-lock-coordinator.js";

export class LockWaitTimeoutError extends Error {
  constructor(readonly lockKey: string, readonly waitedMs: number) {
    super(`timed out after ${waitedMs}ms waiting for lock "${lockKey}"`);
    this.name = "LockWaitTimeoutError";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** SQLITE_BUSY＝锁库瞬时争用（多进程首次并发建库等），按未获得锁重试。 */
function isSqliteBusy(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "SQLITE_BUSY"
  );
}

/**
 * 在 waitMs 内轮询获取锁；瞬时争用重试，其余错误（ABI 失配、锁库损坏）
 * 如实抛出——§9.1 要求此时 fail closed，禁止私自降级为其他锁机制。
 */
export function acquireLockWithWait(
  coordinator: AtomicLockCoordinator,
  key: string,
  waitMs: number,
  staleMs: number,
): AtomicLockLease {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let lease: AtomicLockLease | null;
    try {
      lease = coordinator.tryAcquire(key, { staleMs });
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      lease = null;
    }
    if (lease) return lease;
    if (Date.now() >= deadline) throw new LockWaitTimeoutError(key, waitMs);
    sleepSync(10 + Math.floor(Math.random() * 15));
  }
}
