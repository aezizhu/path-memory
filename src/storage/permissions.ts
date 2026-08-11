/**
 * 中央存储权限治理（02-架构方案 §11.1，03-完整开发计划 Phase 5 工作项 8）：
 * 目录 0700、内容文件与审计 0600。
 *
 * 写路径已在创建时设置权限（atomicWriteFileSync temp 0600、mkdir 0700）；
 * 本模块提供整树校验与修复（安装器／doctor／测试用）。
 */
import fs from "node:fs";
import path from "node:path";

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

export interface PermissionIssue {
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly actualMode: number;
  readonly expectedMode: number;
}

function walk(root: string, visit: (entryPath: string, isDir: boolean) => void): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue; // 符号链接不追（不受管对象，§11.2）
    if (entry.isDirectory()) {
      visit(entryPath, true);
      walk(entryPath, visit);
    } else if (entry.isFile()) {
      visit(entryPath, false);
    }
  }
}

/** 校验整树权限；返回全部偏差（只读，不修复）。 */
export function auditPermissions(storageRoot: string): PermissionIssue[] {
  const issues: PermissionIssue[] = [];
  const check = (entryPath: string, isDir: boolean): void => {
    let mode: number;
    try {
      mode = fs.statSync(entryPath).mode & 0o777;
    } catch {
      return;
    }
    const expected = isDir ? DIR_MODE : FILE_MODE;
    if (mode !== expected) {
      issues.push({ path: entryPath, kind: isDir ? "dir" : "file", actualMode: mode, expectedMode: expected });
    }
  };
  check(storageRoot, true);
  walk(storageRoot, check);
  return issues;
}

/** 修复整树权限为 0700／0600（幂等）。 */
export function ensureSecurePermissions(storageRoot: string): PermissionIssue[] {
  const fixed: PermissionIssue[] = [];
  for (const issue of auditPermissions(storageRoot)) {
    try {
      fs.chmodSync(issue.path, issue.expectedMode);
      fixed.push(issue);
    } catch {
      // 修不动的留给 auditPermissions 下次继续报告
    }
  }
  return fixed;
}
