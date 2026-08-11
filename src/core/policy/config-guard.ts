/**
 * 配置信任边界（02-架构方案 §11.3／§13，01-需求文档 NFR-02）。
 *
 * - `storageRoot` 默认硬编码 `~/.pi/agent/workspace-memory/`，仅可经
 *   Pi 用户级全局 settings 覆盖，绝不接受项目配置覆盖；
 * - 项目本地配置只有在宿主判定项目可信时才可能影响扩展，且即便可信
 *   也不得触碰中央根路径、Master policy 与 scanner 规则。
 */
import path from "node:path";
import os from "node:os";
import type { HostContextPort } from "../ports/host-context-port.js";

/** 生产默认中央存储根（测试一律注入沙箱路径，绝不触真实 ~/.pi/agent）。 */
export function defaultStorageRoot(): string {
  return path.join(os.homedir(), ".pi", "agent", "workspace-memory");
}

export interface StorageRootDecision {
  readonly storageRoot: string;
  /** 项目配置试图覆盖中央根时为 true（供审计／doctor 报警）。 */
  readonly projectOverrideAttempted: boolean;
}

/**
 * 解析中央存储根。项目配置无论是否可信一律不能改变结果——参数只用于
 * 检测覆盖企图并上报，绝不参与取值（§11.3：不允许项目文件修改中央
 * 存储根路径或 Master policy）。
 */
export function resolveStorageRoot(
  userGlobalOverride: string | null | undefined,
  projectConfig: unknown,
): StorageRootDecision {
  const attempted =
    typeof projectConfig === "object" &&
    projectConfig !== null &&
    ("storageRoot" in projectConfig ||
      "masterWritePolicy" in projectConfig ||
      "centralRoot" in projectConfig);
  const root =
    typeof userGlobalOverride === "string" && userGlobalOverride.trim().length > 0
      ? path.resolve(userGlobalOverride)
      : defaultStorageRoot();
  return { storageRoot: root, projectOverrideAttempted: attempted };
}

/**
 * 项目本地扩展配置消毒：本架构默认不需要项目本地记忆配置（§11.3），
 * 因此返回值恒为空对象——未信任项目直接零读取；可信项目的配置也不
 * 获得任何政策面字段（storageRoot／masterWritePolicy／scanner 规则）。
 * 未来若引入项目级可配置项，必须在此白名单化。
 */
export function sanitizeProjectConfig(
  raw: unknown,
  host: HostContextPort,
): Record<string, never> {
  if (!host.isProjectTrusted()) return {};
  void raw; // 可信项目当前也无可用字段：政策面配置只认中央 config。
  return {};
}
