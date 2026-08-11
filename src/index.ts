/**
 * pi-workspace-memory 扩展入口。
 *
 * default export＝Pi 扩展工厂（PiHostAdapter，Phase 6）；同时 re-export
 * host-neutral 领域类型与 ports 供程序化使用。native 依赖（better-sqlite3）
 * 由存储层惰性加载，入口 import 本身不触发。
 */
export const PACKAGE_NAME = "pi-workspace-memory";

export { default } from "./adapters/pi/extension.js";
export * from "./core/domain/index.js";
export * from "./core/ports/index.js";
