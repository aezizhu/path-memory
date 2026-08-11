/**
 * pi-workspace-memory 扩展入口。
 *
 * Phase 2：host-neutral core（领域类型＋六 ports）就位；
 * PiHostAdapter 的生命周期／工具／命令注册在 Phase 6 落地。
 * 入口只 re-export 纯类型与轻量辅助函数，不加载 native 依赖。
 */
export const PACKAGE_NAME = "pi-workspace-memory";

export * from "./core/domain/index.js";
export * from "./core/ports/index.js";
