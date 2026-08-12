/**
 * Pi shim（CC-1 shared 提升）：runtime 实现已上移至 host-neutral 的
 * src/adapters/shared/runtime.ts（新增 access:"full"|"read-only" 选项，
 * Pi 侧缺省 "full"，行为不变）。本文件仅保持既有导入路径与导出面稳定。
 */
export * from "../shared/runtime.js";
