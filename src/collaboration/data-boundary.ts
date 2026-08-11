/**
 * 三层数据边界（02-架构方案 §10.3，03-完整开发计划 Phase 7 工作项 6／14）：
 *
 * 1. 工具层路径拒绝（本模块 `decideChildToolCall`）：handoff 子进程拒绝
 *    读取 storageRoot 下除 `master/` 与目标 workspace 目录之外的任何路径，
 *    以及 `~/.pi`／agent-home 下其他敏感内容；被拒读取写审计（AC-22）。
 * 2. references 校验（本模块 `checkReferences`）：broker 执行前逐条
 *    realpath 规范化，必须位于目标 workspace root 内；越界引用需用户
 *    逐条批准；指向 storageRoot 或 `~/.pi` 的引用无条件拒绝。
 * 3. 回传校验：见 report-back.ts（result 按 reportBack 声明校验）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 路径 P 是否位于 root 内（含 root 自身；先解析为绝对路径）。 */
function isInside(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * realpath 规范化：存在的路径取 realpath（吃掉 symlink 逃逸）；
 * 不存在的路径规范化其最深存在祖先，再拼回剩余段（写目标可能未创建）。
 */
export function canonicalizeForBoundary(inputPath: string, cwd: string): string {
  const absolute = path.isAbsolute(inputPath) ? inputPath : path.resolve(cwd, inputPath);
  let existing = absolute;
  let suffix = "";
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), suffix);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      suffix = path.join(path.basename(existing), suffix);
      existing = parent;
    }
  }
}

export interface HandoffBoundary {
  /** 中央存储根（realpath 后）。 */
  readonly storageRoot: string;
  /** agent-home（PI_CODING_AGENT_DIR 或 ~/.pi；敏感区整体拒绝）。 */
  readonly agentDirs: readonly string[];
  /** 目标 workspace root（子进程 cwd；项目文件可读）。 */
  readonly targetWorkspaceRoot: string;
  /** 目标 workspace UUID（storageRoot 内唯一可读的 workspace 目录）。 */
  readonly targetWorkspaceId: string;
  /** 敏感根的原始（未 realpath）形态：bash 命令文本扫描同时匹配两种写法。 */
  readonly rawSensitiveRoots: readonly string[];
}

export function buildBoundary(options: {
  storageRoot: string;
  targetWorkspaceRoot: string;
  targetWorkspaceId: string;
  agentDir?: string | undefined;
  home?: string;
}): HandoffBoundary {
  const home = options.home ?? os.homedir();
  const agentDirs = [path.join(home, ".pi")];
  if (options.agentDir) agentDirs.push(path.resolve(options.agentDir));
  return {
    storageRoot: canonicalizeForBoundary(options.storageRoot, "/"),
    agentDirs: agentDirs.map((d) => canonicalizeForBoundary(d, "/")),
    targetWorkspaceRoot: canonicalizeForBoundary(options.targetWorkspaceRoot, "/"),
    targetWorkspaceId: options.targetWorkspaceId,
    rawSensitiveRoots: [path.resolve(options.storageRoot), ...agentDirs.map((d) => path.resolve(d))],
  };
}

export type BoundaryDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string; readonly attemptedPath: string };

/** 读路径判定（read／grep／find／ls）。 */
export function decideChildRead(boundary: HandoffBoundary, inputPath: string, cwd: string): BoundaryDecision {
  const target = canonicalizeForBoundary(inputPath, cwd);
  if (isInside(target, boundary.storageRoot)) {
    const masterDir = path.join(boundary.storageRoot, "master");
    const ownWorkspaceDir = path.join(boundary.storageRoot, "workspaces", boundary.targetWorkspaceId);
    if (isInside(target, masterDir) || isInside(target, ownWorkspaceDir)) {
      return { allow: true };
    }
    return {
      allow: false,
      reason: "handoff 子进程禁止读取中央存储中 master/ 与目标 workspace 之外的路径（§10.3 第 1 层）",
      attemptedPath: target,
    };
  }
  for (const agentDir of boundary.agentDirs) {
    if (isInside(target, agentDir)) {
      return {
        allow: false,
        reason: "handoff 子进程禁止读取 agent-home（~/.pi）敏感内容（§10.3 第 1 层）",
        attemptedPath: target,
      };
    }
  }
  return { allow: true };
}

/** 写路径判定（write／edit）：中央存储与 agent-home 一律拒绝；仅目标项目内允许。 */
export function decideChildWrite(boundary: HandoffBoundary, inputPath: string, cwd: string): BoundaryDecision {
  const target = canonicalizeForBoundary(inputPath, cwd);
  if (isInside(target, boundary.storageRoot)) {
    return {
      allow: false,
      reason: "handoff 子进程禁止写入中央存储（Master 始终不可写，§10.3）",
      attemptedPath: target,
    };
  }
  for (const agentDir of boundary.agentDirs) {
    if (isInside(target, agentDir)) {
      return {
        allow: false,
        reason: "handoff 子进程禁止写入 agent-home（~/.pi）",
        attemptedPath: target,
      };
    }
  }
  if (!isInside(target, boundary.targetWorkspaceRoot)) {
    return {
      allow: false,
      reason: "handoff 写权限仅限目标 workspace root 内（writeGrant 不扩大路径范围）",
      attemptedPath: target,
    };
  }
  return { allow: true };
}

/** bash 命令粗粒度扫描：命令文本包含敏感根路径即拒绝（fail closed）。 */
export function decideChildBash(boundary: HandoffBoundary, command: string): BoundaryDecision {
  const sensitiveRoots = [
    boundary.storageRoot,
    ...boundary.agentDirs,
    ...boundary.rawSensitiveRoots,
    "/.pi/",
  ];
  for (const root of sensitiveRoots) {
    if (root.length > 0 && command.includes(root)) {
      return {
        allow: false,
        reason: `bash 命令引用敏感路径（${root}）被 handoff 边界拒绝（§10.3 第 1 层）`,
        attemptedPath: root,
      };
    }
  }
  return { allow: true };
}

/** reference 单条判定结果。 */
export type ReferenceCheck =
  | { readonly kind: "inside"; readonly reference: string; readonly canonical: string }
  | {
      /** 越界但非敏感区：需用户逐条批准（§10.3 第 2 层）。 */
      readonly kind: "escape";
      readonly reference: string;
      readonly canonical: string;
    }
  | {
      /** 指向 storageRoot／agent-home：无条件拒绝。 */
      readonly kind: "forbidden";
      readonly reference: string;
      readonly canonical: string;
      readonly reason: string;
    };

/** references 校验（broker 执行前；§10.3 第 2 层）。 */
export function checkReferences(
  boundary: HandoffBoundary,
  references: readonly string[],
): ReferenceCheck[] {
  return references.map((reference) => {
    const canonical = canonicalizeForBoundary(reference, boundary.targetWorkspaceRoot);
    if (isInside(canonical, boundary.storageRoot)) {
      return {
        kind: "forbidden" as const,
        reference,
        canonical,
        reason: "reference 指向中央存储根，无条件拒绝（§10.3 第 2 层）",
      };
    }
    for (const agentDir of boundary.agentDirs) {
      if (isInside(canonical, agentDir)) {
        return {
          kind: "forbidden" as const,
          reference,
          canonical,
          reason: "reference 指向 agent-home（~/.pi），无条件拒绝（§10.3 第 2 层）",
        };
      }
    }
    if (!isInside(canonical, boundary.targetWorkspaceRoot)) {
      return { kind: "escape" as const, reference, canonical };
    }
    return { kind: "inside" as const, reference, canonical };
  });
}
