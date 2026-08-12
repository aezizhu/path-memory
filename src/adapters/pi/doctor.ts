/**
 * Pi shim（CC-1 shared 提升）：doctor 报告体已上移至
 * src/adapters/shared/doctor-report.ts（{hostName, hostVersion} 参数化）。
 * 本文件补回 Pi 宿主信息，保持既有签名与逐字输出不变。
 */
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { buildDoctorReport as buildSharedDoctorReport } from "../shared/doctor-report.js";
import { resolvePiStorageRoot } from "./storage-root.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";

export { EXTENSION_NAME, EXTENSION_VERSION } from "../shared/doctor-report.js";

/** 生成 §14 全项报告（Pi 宿主：版本段展示 `- Pi：v<PI_VERSION>`）。 */
export function buildDoctorReport(runtime: WorkspaceMemoryRuntime): string {
  return buildSharedDoctorReport(runtime, {
    hostName: "Pi",
    hostVersion: PI_VERSION,
    // 每次报告时新鲜解析（settings 覆盖可能在会话中途变化）。
    storageSource: resolvePiStorageRoot().source,
  });
}
