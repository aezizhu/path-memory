/**
 * Master（主层）记忆模型（02-架构方案 §5.1／§6.4）。
 *
 * 内容 Markdown 是唯一真相源；manifest 为派生数据（§9.4）。
 * 主层在普通 workspace 中只读，唯一写入口：管理员命令、迁移器、
 * 经确认的 promote、经确认的 forget proposal。
 */
import type { Revision } from "./ids.js";

/** 主层四个内容文件的固定文件名。 */
export const MASTER_FILES = [
  "BASE_IDENTITY.md",
  "USER.md",
  "PRINCIPLES.md",
  "MEMORY.md",
] as const;

export type MasterFileName = (typeof MASTER_FILES)[number];

/** 单个受管 Markdown 文件快照（读取时携带完整性信息）。 */
export interface ManagedFileSnapshot {
  readonly fileName: string;
  readonly content: string;
  /** `sha256:...`，与 manifest 记录比对做外部编辑检测（§9.4 第 2 条）。 */
  readonly hash: string;
  /** 文件 mtime（epoch ms），外部编辑检测的另一比对维度。 */
  readonly mtimeMs: number;
}

/** master/manifest.json（§6.4）。 */
export interface MasterManifest {
  readonly schemaVersion: number;
  readonly revision: Revision;
  /** 文件名 → `sha256:...`。 */
  readonly hashes: Readonly<Record<MasterFileName, string>>;
  /** 文件名 → mtime（epoch ms）；外部编辑检测比对维度（§9.4 第 2 条）。 */
  readonly mtimes?: Readonly<Partial<Record<MasterFileName, number>>>;
  /** ISO 8601 最近更新时间。 */
  readonly updatedAt: string;
}

/** 主层聚合读取结果。 */
export interface MasterMemory {
  readonly manifest: MasterManifest;
  /** 所有新 Agent 的默认 Pi 身份基线。 */
  readonly baseIdentity: ManagedFileSnapshot;
  /** Aezi 的稳定资料与偏好。 */
  readonly user: ManagedFileSnapshot;
  /** 跨工作区通用原则（注入超限时必须保留，§6.6）。 */
  readonly principles: ManagedFileSnapshot;
  /** 经确认的跨项目长期知识。 */
  readonly memory: ManagedFileSnapshot;
}
