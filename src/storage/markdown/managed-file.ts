/**
 * 受管 Markdown 文件读取原语（02-架构方案 §6.4／§9.4）。
 *
 * 读取时携带完整性信息（hash＋mtime），供 manifest 比对做崩溃恢复与
 * 外部编辑检测。读取失败显式区分"文件缺失"与"读取错误"，绝不把错误
 * 折叠成空内容（§6.6：不能将读取失败当作空记忆）。
 */
import fs from "node:fs";
import type { ManagedFileSnapshot } from "../../core/domain/master-memory.js";
import { sha256Hex } from "../registry/atomic-file.js";

export type ManagedFileReadResult =
  | { readonly kind: "ok"; readonly snapshot: ManagedFileSnapshot }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly error: string };

export function readManagedFile(filePath: string, fileName: string): ManagedFileReadResult {
  let content: string;
  let mtimeMs: number;
  try {
    content = fs.readFileSync(filePath, "utf-8");
    mtimeMs = fs.statSync(filePath).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "error", error: String(error) };
  }
  return {
    kind: "ok",
    snapshot: { fileName, content, hash: sha256Hex(content), mtimeMs },
  };
}
