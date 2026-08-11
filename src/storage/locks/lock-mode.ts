/**
 * 单一锁权威原则（02-架构方案 §9.1／ADR-05，03-完整开发计划 Phase 5 安全测试）：
 *
 * - `config.json` 的 `lockMode` 是唯一权威（"sqlite" 或 "dir"）；
 *   进程运行中只读，切换属管理员操作（doctor／安装器）。
 * - `lockMode: "sqlite"` 时，本进程 SQLite 不可用（ABI 失配、打开失败、
 *   锁库损坏）必须 fail closed：拒绝一切写操作并报 degraded，
 *   禁止私自降级为 mkdir 锁。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { AtomicLockCoordinator } from "./atomic-lock-coordinator.js";
import { registryLayout } from "../registry/registry-paths.js";

export type LockMode = "sqlite" | "dir";

/** SQLite 能力缺失下的 fail-closed 错误（工具层据此报 degraded）。 */
export class DegradedLockError extends Error {
  readonly code = "LOCK_DEGRADED";
  constructor(detail: string) {
    super(
      `lockMode=sqlite 但本进程无 SQLite 能力：${detail}。` +
        "写操作 fail closed（degraded）；禁止降级为 mkdir 锁（§9.1／ADR-05）。",
    );
    this.name = "DegradedLockError";
  }
}

/** 读取 config.json 的 lockMode；缺失／损坏按默认 "sqlite"。 */
export function readLockMode(storageRoot: string): LockMode {
  const configPath = path.join(path.resolve(storageRoot), "config.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { lockMode?: unknown };
    if (parsed && (parsed.lockMode === "sqlite" || parsed.lockMode === "dir")) {
      return parsed.lockMode;
    }
  } catch {
    // 缺失／损坏走默认
  }
  return "sqlite";
}

/**
 * fail-closed 假坐标器：任何 tryAcquire 抛 DegradedLockError——
 * 绝不产生锁（因此绝不允许写），也绝不触碰 mkdir 锁方案。
 * 经 Object.create 绕过基类构造器（构造器惰性开库，但语义上本对象
 * 不允许持有任何库连接）。
 */
export function failClosedLockCoordinator(detail: string): AtomicLockCoordinator {
  const coordinator = Object.create(AtomicLockCoordinator.prototype) as AtomicLockCoordinator;
  const reject = (): never => {
    throw new DegradedLockError(detail);
  };
  Object.defineProperty(coordinator, "tryAcquire", { value: reject });
  return coordinator;
}

export interface LockCoordinatorDecision {
  readonly mode: LockMode;
  readonly degraded: boolean;
  readonly coordinator: AtomicLockCoordinator;
}

/**
 * 按 lockMode 与本进程 SQLite 能力决定锁坐标器。
 *
 * - sqlite＋能力可用 → 共享 SQLite 坐标器（正常路径）；
 * - sqlite＋能力不可用 → fail closed（degraded），绝不降级；
 * - dir → 本仓当前不提供 mkdir 实现（安装器默认写 sqlite），同样
 *   fail closed 并提示走 doctor——宁可拒绝写也不引入第二套锁语义。
 *
 * `sqliteAvailable` 为测试注入口；生产默认现场探测。
 */
export function createLockCoordinatorForMode(
  storageRoot: string,
  options: { readonly sqliteAvailable?: boolean } = {},
): LockCoordinatorDecision {
  const mode = readLockMode(storageRoot);
  const layout = registryLayout(storageRoot);
  if (mode === "sqlite") {
    const available = options.sqliteAvailable ?? probeSqliteAvailable();
    if (!available) {
      return {
        mode,
        degraded: true,
        coordinator: failClosedLockCoordinator("better-sqlite3 加载/打开失败"),
      };
    }
    return { mode, degraded: false, coordinator: AtomicLockCoordinator.shared(layout.locksDbPath) };
  }
  return {
    mode,
    degraded: true,
    coordinator: failClosedLockCoordinator(
      'lockMode="dir" 的 mkdir 锁实现未启用；请经 /memory-doctor 切回 "sqlite"',
    ),
  };
}

/** 现场探测 better-sqlite3 是否可加载并打开内存库。 */
export function probeSqliteAvailable(): boolean {
  try {
    const req = createRequire(import.meta.url);
    const Database = req("better-sqlite3") as new (p: string) => { close(): void };
    const db = new Database(":memory:");
    db.close();
    return true;
  } catch {
    return false;
  }
}
