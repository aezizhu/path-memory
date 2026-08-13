/**
 * 防丢更新 fence 回归助手（§9.1／atomic-lock-coordinator）。
 *
 * 制造设计内的 stale-but-alive 夺锁而无需 wall-clock 等待：victim 锁行携带一个
 * 非空 incarnation；peer 对 victim 的 pid 观察到一个「不同的」incarnation（＝
 * 持锁进程已被替换的语义），于是 `tryAcquire` 走 `!sameIncarnation &&
 * !unknownIncarnation` 分支、以 `staleMs: 0` 确定性夺锁。两个协调器指向同一把
 * SQLite 锁库（与 store 注入的 lockCoordinator 一致），因此 peer 能在 victim
 * 仍「持有」租约时把它抢走并提交，精确复现被挂起的持锁者恢复后覆盖他人已提交
 * 写的丢更新路径——用来证明 store 的发布前 fence 会放弃写入而非覆盖。
 */
import { AtomicLockCoordinator } from "../../src/storage/locks/atomic-lock-coordinator.js";

const VICTIM_PID = 424242;
const PEER_PID = 999999;

export function stealableCoordinators(dbPath: string): {
  victim: AtomicLockCoordinator;
  peer: AtomicLockCoordinator;
} {
  const victim = new AtomicLockCoordinator(dbPath, {
    pid: VICTIM_PID,
    incarnation: "victim-incarnation",
  });
  const peer = new AtomicLockCoordinator(dbPath, {
    pid: PEER_PID,
    incarnation: "peer-incarnation",
    // victim 的 pid 观察到不同 incarnation → alive-but-replaced → staleMs 0 即夺锁；
    // 绝不对真实 pid 发探测信号（固定返回，避免误触真实进程）。
    probeIncarnation: (pid) =>
      pid === VICTIM_PID ? "victim-REPLACED" : pid === PEER_PID ? "peer-incarnation" : null,
  });
  return { victim, peer };
}
