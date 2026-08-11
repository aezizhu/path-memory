/**
 * 路径安全护栏（02-架构方案 §11.2，01-需求文档 NFR-02）：
 *
 * - 所有对外来路径的落盘前先 canonicalize（解符号链接）；
 * - 阻止 `..` 遍历与符号链接把写入导向中央根之外；
 * - workspace ID 只能是验证后的 UUID（ids.ts asWorkspaceId），
 *   绝不把用户参数直接拼入中央路径。
 */
import path from "node:path";
import { canonicalStoragePathSync } from "./canonical-storage-path.js";

export class PathEscapeError extends Error {
  constructor(readonly candidate: string, readonly root: string) {
    super(`path escapes storage root: ${candidate} (root: ${root})`);
    this.name = "PathEscapeError";
  }
}

/** child 是否位于 parent 内（均须已 canonical；相等视为 inside）。 */
export function isInsidePath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 断言 candidate（canonicalize 后）位于 canonical root 之内并返回
 * canonical 路径；`..` 遍历与符号链接逃逸均在此被拒。
 */
export function assertInsideRoot(rootPath: string, candidate: string): string {
  const canonicalRoot = canonicalStoragePathSync(rootPath);
  const canonicalCandidate = canonicalStoragePathSync(candidate);
  if (!isInsidePath(canonicalRoot, canonicalCandidate)) {
    throw new PathEscapeError(candidate, rootPath);
  }
  return canonicalCandidate;
}

/**
 * 断言 candidate（canonicalize 后）位于 forbidden 根之外。
 * export 禁写业务项目目录／中央根用（§6.8）。
 */
export function assertOutsideRoots(
  candidate: string,
  forbiddenRoots: readonly { readonly root: string; readonly label: string }[],
): string {
  const canonicalCandidate = canonicalStoragePathSync(candidate);
  for (const { root, label } of forbiddenRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalStoragePathSync(root);
    } catch {
      continue; // 根路径本身不可解析（已删除等）＝无从落入
    }
    if (isInsidePath(canonicalRoot, canonicalCandidate)) {
      const error = new PathEscapeError(candidate, root);
      error.message = `export target refused: ${candidate} 位于禁写目录（${label}: ${root}）`;
      throw error;
    }
  }
  return canonicalCandidate;
}
