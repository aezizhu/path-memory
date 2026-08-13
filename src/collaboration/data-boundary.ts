/**
 * 三层数据边界（02-架构方案 §10.3，03-完整开发计划 Phase 7 工作项 6／14）：
 *
 * 1. 工具层路径拒绝（本模块 `decideChildToolCall`）：handoff 子进程拒绝
 *    读取 storageRoot 下除 `master/` 与目标 workspace 目录之外的任何路径，
 *    以及两宿主的 agent-home（`~/.pi`、`~/.claude`／`~/.claude.json`）下的
 *    敏感内容；被拒读取写审计（AC-22）。
 * 2. references 校验（本模块 `checkReferences`）：broker 执行前逐条
 *    realpath 规范化，必须位于目标 workspace root 内；越界引用需用户
 *    逐条批准；指向 storageRoot 或 agent-home（`~/.pi`／`~/.claude`）的
 *    引用无条件拒绝。
 * 3. 回传校验：见 report-back.ts（result 按 reportBack 声明校验）。
 */
import os from "node:os";
import path from "node:path";
import { canonicalStoragePathSync } from "../storage/canonical-storage-path.js";

/** 路径 P 是否位于 root 内（含 root 自身；先解析为绝对路径）。 */
function isInside(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 按 Pi 工具的路径语义（dist/utils/paths.js normalizePath，expandTilde 默认 true、
 * stripAtPrefix）预处理输入字符串：剥离前导 `@`、展开 `~`／`~/`→homedir，
 * 再按 cwd 解析为绝对路径。guard 的判定必须与 Pi 实际执行路径逐字节对齐，
 * 否则 `~`／`@`／相对路径变体会产生边界绕过（FR-29／AC-22）。
 */
function normalizeLikePi(inputPath: string, cwd: string, home: string): string {
  let s = inputPath;
  if (s.startsWith("@")) s = s.slice(1);
  if (s === "~") {
    s = home;
  } else if (s.startsWith("~/") || (process.platform === "win32" && s.startsWith("~\\"))) {
    s = path.join(home, s.slice(2));
  }
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(cwd, s);
}

/**
 * 边界判定用规范化：先按 Pi 语义展开 `@`／`~`，再用 canonicalStoragePathSync
 * （fs.realpathSync.native，同时归一化 symlink 逃逸与大小写不敏感文件系统上的
 * 大小写——macOS 上非-native realpathSync 不归一化大小写，是历史绕过根因），
 * 使 guard 与 Pi 内建工具对同一字符串解析严格一致。不存在的写目标由
 * canonicalStoragePathSync 归一化其最深存在祖先后拼回剩余段。
 * 无法规范化（ELOOP／EACCES 等）时抛错，由调用方 fail-closed 处理。
 */
export function canonicalizeForBoundary(
  inputPath: string,
  cwd: string,
  home: string = os.homedir(),
): string {
  return canonicalStoragePathSync(normalizeLikePi(inputPath, cwd, home));
}

export interface HandoffBoundary {
  /** 中央存储根（realpath 后）。 */
  readonly storageRoot: string;
  /** agent-home（~/.pi、~/.claude／~/.claude.json，及可选 PI_CODING_AGENT_DIR；敏感区整体拒绝）。 */
  readonly agentDirs: readonly string[];
  /** 目标 workspace root（子进程 cwd；项目文件可读）。 */
  readonly targetWorkspaceRoot: string;
  /** 目标 workspace UUID（storageRoot 内唯一可读的 workspace 目录）。 */
  readonly targetWorkspaceId: string;
  /** 敏感根的原始（未 realpath）形态：bash 命令文本扫描同时匹配两种写法。 */
  readonly rawSensitiveRoots: readonly string[];
  /** `~` 展开所用 homedir：判定必须与 Pi 工具（子进程 homedir）一致地展开。 */
  readonly home: string;
}

export function buildBoundary(options: {
  storageRoot: string;
  targetWorkspaceRoot: string;
  targetWorkspaceId: string;
  agentDir?: string | undefined;
  home?: string;
}): HandoffBoundary {
  const home = options.home ?? os.homedir();
  // agent-home 敏感区：两个宿主的凭据／配置存储都无条件保护，且与宿主无关
  // （对称防护）——`~/.pi` 是 Pi 的 agent-home，`~/.claude`／`~/.claude.json`
  // 是 Claude Code 的 OAuth 凭据（`~/.claude/.credentials.json`）与跨工作区
  // 会话／项目配置存储。二者互为镜像：只保护当前宿主的 home 会留下另一宿主
  // 的凭据可被 handoff 子进程经 read／bash 读出、再经 report-back 外泄的缺口
  // （§10.3 第 1 层；`~/.claude.json` 是与 `~/.claude/` 平级的单独文件）。
  const agentDirs = [
    path.join(home, ".pi"),
    path.join(home, ".claude"),
    path.join(home, ".claude.json"),
  ];
  if (options.agentDir) agentDirs.push(path.resolve(options.agentDir));
  return {
    storageRoot: canonicalizeForBoundary(options.storageRoot, "/", home),
    agentDirs: agentDirs.map((d) => canonicalizeForBoundary(d, "/", home)),
    targetWorkspaceRoot: canonicalizeForBoundary(options.targetWorkspaceRoot, "/", home),
    targetWorkspaceId: options.targetWorkspaceId,
    rawSensitiveRoots: [path.resolve(options.storageRoot), ...agentDirs.map((d) => path.resolve(d))],
    home,
  };
}

export type BoundaryDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string; readonly attemptedPath: string };

/** 读路径判定（read／grep／find／ls）。 */
export function decideChildRead(boundary: HandoffBoundary, inputPath: string, cwd: string): BoundaryDecision {
  let target: string;
  try {
    target = canonicalizeForBoundary(inputPath, cwd, boundary.home);
  } catch (error) {
    // 规范化失败（ELOOP／EACCES 等）无法证明目标不在敏感区 → fail-closed 拒绝。
    return {
      allow: false,
      reason: `路径规范化失败，无法证明不越界，fail-closed 拒绝（${String(error)}）`,
      attemptedPath: inputPath,
    };
  }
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
        reason: "handoff 子进程禁止读取 agent-home（~/.pi／~/.claude）敏感内容（§10.3 第 1 层）",
        attemptedPath: target,
      };
    }
  }
  return { allow: true };
}

/** 写路径判定（write／edit）：中央存储与 agent-home 一律拒绝；仅目标项目内允许。 */
export function decideChildWrite(boundary: HandoffBoundary, inputPath: string, cwd: string): BoundaryDecision {
  let target: string;
  try {
    target = canonicalizeForBoundary(inputPath, cwd, boundary.home);
  } catch (error) {
    return {
      allow: false,
      reason: `路径规范化失败，无法证明写目标在允许范围内，fail-closed 拒绝（${String(error)}）`,
      attemptedPath: inputPath,
    };
  }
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
        reason: "handoff 子进程禁止写入 agent-home（~/.pi／~/.claude）",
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

/**
 * bash 命令粗粒度分词：按空白与常见 shell 分隔符切分并剥离引号，仅保留
 * 「像路径」的 token（含 `/`、前导 `~`、`..` 或前导 `@`）供逐条规范化。
 * 纯命令名／选项（cat、--flag）不含上述特征，跳过以免误判。
 */
function extractPathLikeTokens(command: string): string[] {
  const tokens: string[] = [];
  for (const raw of command.split(/[\s;|&<>()]+/)) {
    const t = raw.replace(/^['"`]+/, "").replace(/['"`]+$/, "");
    if (t.length === 0) continue;
    if (t.includes("/") || t.startsWith("~") || t.includes("..") || t.startsWith("@")) {
      tokens.push(t);
    }
  }
  return tokens;
}

/**
 * bash 命令边界扫描（fail-closed）。两道防线：
 * (a) 原始子串匹配：命中敏感根的绝对／原始（未 realpath）形态直接拒绝；
 * (b) 逐 token 规范化：展开 `~`／`@`、按子进程 cwd（目标 workspace root）
 *     解析相对路径、native realpath 归一化大小写与 symlink 后判 isInside——
 *     堵住相对路径（`cat ../../workspace-memory/...`）与大小写变体绕过。
 */
export function decideChildBash(boundary: HandoffBoundary, command: string): BoundaryDecision {
  const sensitiveRoots = [boundary.storageRoot, ...boundary.agentDirs];
  // `/.pi/`／`/.claude/`／`/.claude.json` 原始子串：堵 shell 自行展开的写法
  // （`$HOME/.pi/...`、`$HOME/.claude/...`、`$HOME/.claude.json`——`$HOME`／
  // `${HOME}` 由 shell 展开，token 规范化看不见它）。`.claude.json` 是与
  // `.claude/` 平级的**扁平文件**（无尾斜杠），`/.claude/` 子串不覆盖它——
  // 少了它 `cat $HOME/.claude.json` 会漏读 CC 跨工作区配置／MCP env 凭据。
  const rawRoots = [...sensitiveRoots, ...boundary.rawSensitiveRoots, "/.pi/", "/.claude/", "/.claude.json"];
  for (const root of rawRoots) {
    if (root.length > 0 && command.includes(root)) {
      return {
        allow: false,
        reason: `bash 命令引用敏感路径（${root}）被 handoff 边界拒绝（§10.3 第 1 层）`,
        attemptedPath: root,
      };
    }
  }
  for (const token of extractPathLikeTokens(command)) {
    let canonical: string;
    try {
      canonical = canonicalizeForBoundary(token, boundary.targetWorkspaceRoot, boundary.home);
    } catch {
      return {
        allow: false,
        reason: `bash 命令路径参数无法规范化，fail-closed 拒绝（${token}）`,
        attemptedPath: token,
      };
    }
    for (const root of sensitiveRoots) {
      if (isInside(canonical, root)) {
        return {
          allow: false,
          reason: `bash 命令引用敏感路径（${token} → ${canonical}）被 handoff 边界拒绝（§10.3 第 1 层）`,
          attemptedPath: canonical,
        };
      }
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
    let canonical: string;
    try {
      canonical = canonicalizeForBoundary(reference, boundary.targetWorkspaceRoot, boundary.home);
    } catch (error) {
      // 无法规范化 → 无法证明在 workspace 内 → fail-closed 归 forbidden（不静默 inside）。
      return {
        kind: "forbidden" as const,
        reference,
        canonical: reference,
        reason: `reference 路径规范化失败，fail-closed 拒绝（${String(error)}）`,
      };
    }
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
          reason: "reference 指向 agent-home（~/.pi／~/.claude），无条件拒绝（§10.3 第 2 层）",
        };
      }
    }
    if (!isInside(canonical, boundary.targetWorkspaceRoot)) {
      return { kind: "escape" as const, reference, canonical };
    }
    return { kind: "inside" as const, reference, canonical };
  });
}
