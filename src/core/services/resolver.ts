/**
 * Workspace Resolver 纯算法层（02-架构方案 §6.2）。
 *
 * 输入 cwd＋Registry 快照＋环境探测（ResolverEnv），输出五级匹配结果：
 * exact → nearest ancestor → fs-identity → git root → cwd fallback。
 *
 * 硬约束（§6.2）：
 * - 不得仅依赖目录 basename 或 Git remote 自动复用私有记忆；
 * - 模糊匹配（多 inode 候选、remote 摘要命中）只产生 rebind proposal，
 *   解析结果仍为新 workspace，绝不自动合并。
 *
 * 本层为纯函数：UUID 生成与 Registry 写入由 storage/registry 层在锁内完成。
 */
import path from "node:path";
import { asWorkspaceId } from "../domain/ids.js";
import type { WorkspaceId } from "../domain/ids.js";
import type { WorkspaceIdentity } from "../domain/workspace-identity.js";
import type {
  RebindCandidate,
  RegistryDocument,
  ResolverEnv,
  ResolverMatch,
} from "../domain/registry-types.js";

/** 无 remote 仓库的哨兵摘要（sha256("")）；不参与复制检测（§6.2 约束）。 */
export const EMPTY_REMOTE_HASH =
  "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

interface RegistryEntry {
  readonly workspaceId: WorkspaceId;
  readonly identity: WorkspaceIdentity;
}

function entriesOf(doc: RegistryDocument): RegistryEntry[] {
  const entries: RegistryEntry[] = [];
  for (const [rawId, identity] of Object.entries(doc.workspaces)) {
    const workspaceId = asWorkspaceId(rawId);
    // 非 UUID 键属于损坏数据，resolver 静默跳过（doctor 负责报告）。
    if (workspaceId) entries.push({ workspaceId, identity });
  }
  return entries;
}

/** b 是否为 a 的严格祖先（含边界分隔符校验，防 /a/b 误匹配 /a/bc）。 */
function isStrictAncestor(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return false;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : ancestor + path.sep;
  return descendant.startsWith(prefix);
}

/**
 * 条目记录的 canonical path 是否已失效：路径不存在，或现存路径的
 * device＋inode 与注册时不同（原目录已被移走，路径被其他目录占据）。
 */
function registeredPathDefunct(env: ResolverEnv, identity: WorkspaceIdentity): boolean {
  if (!env.pathExists(identity.canonicalPath)) return true;
  if (!identity.fsIdentity) return false;
  const current = env.fsIdentityOf(identity.canonicalPath);
  if (!current) return true;
  return (
    current.device !== identity.fsIdentity.device ||
    current.inode !== identity.fsIdentity.inode
  );
}

/**
 * 五级解析（§6.2 算法第 1–8 步）。
 *
 * 返回的 `kind: "new"` 不代表已注册：调用方（RegistryStore）须在
 * Registry 锁内以最新快照重跑本函数后再插入新 UUID，保证并发注册收敛。
 */
export function resolveWorkspaceMatch(
  cwd: string,
  doc: RegistryDocument,
  env: ResolverEnv,
): ResolverMatch {
  // 第 1 步：canonicalize（realpath／大小写／symlink／尾斜杠）。
  const canonical = env.canonicalize(cwd);
  const entries = entriesOf(doc);

  // 第 2 步：exact canonical path。
  // 路径消失后重建（inode 变化）仍按 exact 命中：canonical path 是身份锚点。
  const exact = entries.find((e) => e.identity.canonicalPath === canonical);
  if (exact) {
    return { kind: "exact", workspaceId: exact.workspaceId, rootPath: canonical };
  }

  // 第 3 步：最近已注册祖先。
  let nearest: RegistryEntry | null = null;
  for (const entry of entries) {
    if (!isStrictAncestor(entry.identity.canonicalPath, canonical)) continue;
    if (
      !nearest ||
      entry.identity.canonicalPath.length > nearest.identity.canonicalPath.length
    ) {
      nearest = entry;
    }
  }
  if (nearest) {
    return {
      kind: "ancestor",
      workspaceId: nearest.workspaceId,
      rootPath: nearest.identity.canonicalPath,
    };
  }

  // 第 4 步：device＋inode 匹配已失效路径（同卷 rename／move）。
  const cwdIdentity = env.fsIdentityOf(canonical);
  const inodeCandidates = cwdIdentity
    ? entries.filter(
        (e) =>
          e.identity.fsIdentity !== null &&
          e.identity.fsIdentity.device === cwdIdentity.device &&
          e.identity.fsIdentity.inode === cwdIdentity.inode &&
          registeredPathDefunct(env, e.identity),
      )
    : [];
  if (inodeCandidates.length === 1) {
    const hit = inodeCandidates[0]!;
    return {
      kind: "fs-identity",
      workspaceId: hit.workspaceId,
      rootPath: canonical,
      staleRegisteredPath: hit.identity.canonicalPath,
    };
  }

  // 第 5 步：候选 root ＝ Git root（若有）否则 canonical cwd。
  const gitRoot = env.gitRootOf(canonical);
  const candidateRoot = gitRoot ?? canonical;

  // 第 6 步：候选 root 再查 Registry。
  if (candidateRoot !== canonical) {
    const rootHit = entries.find((e) => e.identity.canonicalPath === candidateRoot);
    if (rootHit) {
      return { kind: "git-root", workspaceId: rootHit.workspaceId, rootPath: candidateRoot };
    }
  }

  // 第 7–8 步：无匹配 → 新 workspace；模糊线索只产生 rebind proposal。
  const candidates: RebindCandidate[] = [];
  // 多 inode 候选＝ambiguous，全部列入 proposal。
  if (inodeCandidates.length > 1) {
    for (const c of inodeCandidates) {
      candidates.push({
        workspaceId: c.workspaceId,
        registeredPath: c.identity.canonicalPath,
        registeredPathExists: env.pathExists(c.identity.canonicalPath),
        via: "fs-identity",
      });
    }
    return {
      kind: "new",
      rootPath: candidateRoot,
      rebindProposal: {
        newPath: candidateRoot,
        reason: "ambiguous-fs-identity",
        candidates,
      },
    };
  }

  // 复制／跨卷移动检测：remote 摘要相同的其他条目（哨兵值不参与）。
  const remoteHash = gitRoot ? env.gitRemoteHashOf(gitRoot) : null;
  if (remoteHash && remoteHash !== EMPTY_REMOTE_HASH) {
    for (const entry of entries) {
      if (entry.identity.gitIdentity?.remoteHash !== remoteHash) continue;
      if (entry.identity.canonicalPath === candidateRoot) continue;
      candidates.push({
        workspaceId: entry.workspaceId,
        registeredPath: entry.identity.canonicalPath,
        // 旧路径仍在＝疑似 copy（不继承私有记忆）；已消失＝疑似跨卷 move。
        registeredPathExists: env.pathExists(entry.identity.canonicalPath),
        via: "git-remote",
      });
    }
  }
  return {
    kind: "new",
    rootPath: candidateRoot,
    rebindProposal:
      candidates.length > 0
        ? { newPath: candidateRoot, reason: "git-remote-match", candidates }
        : null,
  };
}
