/**
 * ResolverEnv 的文件系统实现（02-架构方案 §6.2 探测步骤）。
 *
 * 全部探测容错：任何 I/O 失败返回 null／false，绝不抛出——resolver 运行在
 * session_start 关键路径上，探测失败只能降级匹配精度，不能阻断会话。
 *
 * Git 探测采用纯文件系统解析（.git 目录／worktree gitdir 文件／config 的
 * remote url），不依赖 git 可执行文件，保证测试与无 git 环境下行为一致。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalStoragePathSync } from "../canonical-storage-path.js";
import { sha256Hex } from "./atomic-file.js";
import type { FsIdentity } from "../../core/domain/workspace-identity.js";
import type { ResolverEnv } from "../../core/domain/registry-types.js";

/**
 * canonical path 规范化（§6.2 第 1 步）：
 * path.resolve 去尾斜杠／相对段 → symlink 逐段解出 → realpath.native
 * 还原磁盘真实大小写（大小写不敏感卷上两种拼写收敛为同一 canonical 串）。
 * 不存在的尾段保留字面值（canonicalStoragePathSync 已处理）。
 */
export function canonicalizePath(p: string): string {
  try {
    return canonicalStoragePathSync(p);
  } catch {
    // ELOOP 等病态输入：退回 resolve（仍保证绝对＋去尾斜杠），不阻断解析。
    return path.resolve(p);
  }
}

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** 目录 device＋inode（同卷 rename 侦测锚点）。 */
export function fsIdentityOfPath(p: string): FsIdentity | null {
  const stat = statOrNull(p);
  if (!stat) return null;
  return { device: stat.dev, inode: stat.ino };
}

/**
 * 包含 p 的最近 Git root：自 p 向上找第一个含 `.git`（目录或 worktree
 * gitdir 文件）的目录。worktree 返回 worktree 自身根（其私有 `.git` 文件
 * 所在目录），与 `git rev-parse --show-toplevel` 语义一致。
 */
export function gitRootOfPath(p: string): string | null {
  let current = canonicalizePath(p);
  // 若 p 本身不存在（少见：resolver 输入通常为 cwd），向上找存在的祖先。
  while (!statOrNull(current)?.isDirectory()) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  for (;;) {
    const dotGit = path.join(current, ".git");
    try {
      if (fs.existsSync(dotGit)) return current;
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** 定位 git common dir（worktree 经 gitdir → commondir 两跳）。 */
function gitCommonDirOf(gitRoot: string): string | null {
  const dotGit = path.join(gitRoot, ".git");
  let gitDir: string;
  const stat = statOrNull(dotGit);
  if (!stat) return null;
  if (stat.isDirectory()) {
    gitDir = dotGit;
  } else {
    // worktree：.git 是内容为 "gitdir: <path>" 的文件。
    let content: string;
    try {
      content = fs.readFileSync(dotGit, "utf-8");
    } catch {
      return null;
    }
    const match = /^gitdir:\s*(.+)\s*$/m.exec(content);
    if (!match) return null;
    gitDir = path.resolve(gitRoot, match[1]!.trim());
  }
  try {
    const commonDirFile = path.join(gitDir, "commondir");
    if (fs.existsSync(commonDirFile)) {
      const rel = fs.readFileSync(commonDirFile, "utf-8").trim();
      return path.resolve(gitDir, rel);
    }
  } catch {
    return null;
  }
  return gitDir;
}

/**
 * remote 集合摘要：解析 config 中全部 [remote "..."] 的 url，排序去重后
 * sha256。无 remote 返回 sha256("")＝EMPTY_REMOTE_HASH 哨兵（不参与复制
 * 检测）；无 .git／解析失败返回 null。
 */
export function gitRemoteHashOfRoot(gitRoot: string): string | null {
  const commonDir = gitCommonDirOf(gitRoot);
  if (!commonDir) return null;
  let config: string;
  try {
    config = fs.readFileSync(path.join(commonDir, "config"), "utf-8");
  } catch {
    return null;
  }
  const urls = new Set<string>();
  let inRemoteSection = false;
  for (const rawLine of config.split("\n")) {
    const line = rawLine.trim();
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      inRemoteSection = /^remote\s+"/.test(section[1]!);
      continue;
    }
    if (!inRemoteSection) continue;
    const url = /^url\s*=\s*(.+)$/.exec(line);
    if (url) urls.add(url[1]!.trim());
  }
  return sha256Hex([...urls].sort().join("\n"));
}

/** 生产用 ResolverEnv（storage 层组装，核心层只见接口）。 */
export function createFsResolverEnv(): ResolverEnv {
  return {
    canonicalize: canonicalizePath,
    // posix/darwin 尊重 $HOME——集成测试以 HOME=<tmp> 注入 fake 家目录。
    homedir: () => os.homedir(),
    pathExists: (p) => statOrNull(p) !== null,
    fsIdentityOf: fsIdentityOfPath,
    gitRootOf: gitRootOfPath,
    gitRemoteHashOf: gitRemoteHashOfRoot,
  };
}
