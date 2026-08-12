/**
 * 进程内 per-path 互斥队列（CC-1 §文件树）：同一路径的变更操作在本进程
 * 内按提交顺序串行执行（path-keyed promise 链）。Pi 宿主用其自带的
 * withFileMutationQueue；本实现供无该设施的宿主（CC hooks／MCP server）
 * 注入 ActionDeps.queue。跨进程互斥不在此层——仍由存储层
 * AtomicLockCoordinator 执法。
 */
import path from "node:path";

/** 各路径当前链尾（已吞掉 rejection，供下一个排队者衔接）。 */
const tails = new Map<string, Promise<void>>();

export function withSharedFileMutationQueue<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = tails.get(key) ?? Promise.resolve();
  // 前序操作失败不阻塞后续排队者；每个调用方只拿到自己那次 operation 的结果。
  const run = previous.then(operation);
  const tail: Promise<void> = run
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      // 链已排空时清掉 map 条目，避免长驻进程无限累积路径键。
      if (tails.get(key) === tail) tails.delete(key);
    });
  tails.set(key, tail);
  return run;
}
