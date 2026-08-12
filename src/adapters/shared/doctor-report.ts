/**
 * /memory-doctor 只读诊断报告体（02-架构方案 §14 清单，逐项对应；
 * CC-1 提升为 host-neutral shared 层，宿主名与版本参数化）。
 *
 * 诊断只读：不修复、不删除、不覆盖任何数据（投影修复等 sanctioned
 * recovery 只发生在 session_start 加载路径，此处仅报告失配现状）。
 */
import fs from "node:fs";
import { forbiddenWorkspaceRootReason } from "../../core/services/resolver.js";
import { createFsResolverEnv } from "../../storage/registry/resolver-env.js";
import { registryLayout } from "../../storage/registry/registry-paths.js";
import { readWorkspaceMeta } from "../../storage/registry/identity-projection.js";
import { auditPermissions } from "../../storage/permissions.js";
import { readRecentAuditEvents } from "../../storage/registry/atomic-file.js";
import { modeSupportsConfirmation } from "../../core/ports/index.js";
import type { WorkspaceMemoryRuntime } from "./runtime.js";
import { centralConfigPath } from "./central-config.js";

/** 扩展名与版本（与 package.json 同步；不 import 入口模块以避免环依赖）。 */
export const EXTENSION_NAME = "path-memory";
export const EXTENSION_VERSION = "0.2.0";

/** 宿主标识（版本段展示；Pi＝{"Pi", PI_VERSION}，CC＝{"Claude Code", …}）。 */
export interface DoctorHostInfo {
  readonly hostName: string;
  readonly hostVersion: string;
  /**
   * 中央存储根决策分支（CC-5 共享 resolver；shared/storage-root.ts 四分支
   * ＋Pi 独有 "user-settings"）。双宿主 doctor 都报告，缺省 "unknown"。
   */
  readonly storageSource?: string;
}

function tail(value: string | null | undefined, keep = 96): string {
  if (!value) return "（无）";
  return value.length > keep ? `…${value.slice(-keep)}` : value;
}

/** 生成 §14 全项报告（纯字符串；调用方决定展示通道）。 */
export function buildDoctorReport(runtime: WorkspaceMemoryRuntime, host: DoctorHostInfo): string {
  const lines: string[] = ["# /memory-doctor（只读诊断）", ""];

  // 1. 扩展版本和宿主版本。
  lines.push("## 版本");
  lines.push(`- 扩展：${EXTENSION_NAME} v${EXTENSION_VERSION}`);
  lines.push(`- ${host.hostName}：v${host.hostVersion}`);
  lines.push("");

  // 2. cwd／canonical cwd／resolved root。
  const env = createFsResolverEnv();
  let canonicalCwd = runtime.cwd;
  try {
    canonicalCwd = env.canonicalize(runtime.cwd);
  } catch {
    // canonicalize 容错：失败时报原值。
  }
  lines.push("## 路径解析");
  lines.push(`- ctx.cwd：${runtime.cwd}`);
  lines.push(`- canonical cwd：${canonicalCwd}`);
  lines.push(
    `- resolved root：${
      runtime.resolved?.rootPath ??
      (runtime.noWorkspace
        ? `（无工作区：master-only，禁止根=${runtime.noWorkspace.reason}）`
        : "（未绑定）")
    }`,
  );
  lines.push(`- storage root：${runtime.storageRoot}`);
  lines.push(`- storage 决策分支：${host.storageSource ?? "unknown"}`);
  lines.push("");

  // 3. workspace ID、匹配方式和 Agent 名称。
  lines.push("## Workspace 身份");
  if (runtime.resolved) {
    lines.push(`- workspace ID：${runtime.resolved.workspaceId}`);
    lines.push(`- matchedBy：${runtime.resolved.matchedBy}${runtime.resolved.isNew ? "（本次新建）" : ""}`);
    lines.push(`- Agent 名称：${runtime.agentName()}`);
    lines.push(`- rebind 待确认：${runtime.needsRebind ? "是（运行 /memory-rebind）" : "否"}`);
  } else if (runtime.noWorkspace) {
    lines.push(
      `- 无工作区：master-only 模式（cwd 为禁止根=${runtime.noWorkspace.reason}，§7.1 规则 2——本会话无 Agent 人格、零注册）`,
    );
  } else {
    lines.push(`- 未绑定 workspace（${runtime.fatalError ?? runtime.writesBlockedReason ?? "unknown"}）`);
  }
  lines.push("");

  // 4. Master／workspace revision 和 manifest hash。
  const layers = runtime.loadLayers();
  lines.push("## 层与 revision");
  if (layers.master) {
    const files = Object.entries(layers.master.manifest.hashes)
      .map(([name, hash]) => `${name}=${tail(hash, 16)}`)
      .join(", ");
    lines.push(`- Master：revision ${layers.master.manifest.revision}（${files}）`);
  } else {
    lines.push(`- Master：DEGRADED——${layers.masterError}`);
  }
  if (layers.workspace) {
    const files = Object.entries(layers.workspace.meta.hashes)
      .map(([name, hash]) => `${name}=${tail(hash, 16)}`)
      .join(", ");
    lines.push(
      `- Workspace：revision ${layers.workspace.meta.revision} · identityRevision ${layers.workspace.meta.identityRevision}（${files}）`,
    );
  } else {
    lines.push(`- Workspace：DEGRADED——${layers.workspaceError}`);
  }
  lines.push("");

  // 5. store 权限、schema、锁和备份状态。
  lines.push("## 存储健康");
  const configState = runtime.configLoad.state;
  lines.push(
    `- config.json：${configState === "loaded" ? "已加载" : configState === "missing-defaults" ? "缺失（默认值生效）" : `损坏（默认值生效）：${runtime.configLoad.error}`}（${centralConfigPath(runtime.storageRoot)}）`,
  );
  lines.push(`- lockMode：${runtime.configLoad.config.lockMode}`);
  lines.push(
    `- SQLite 锁能力：${runtime.sqliteAvailable ? "可用" : `不可用——写路径 fail closed（§9.1）`}`,
  );
  lines.push(
    `- 写路径：${runtime.writesBlocked ? `封锁——${runtime.writesBlockedReason}` : "开放"}`,
  );
  if (fs.existsSync(runtime.storageRoot)) {
    const issues = auditPermissions(runtime.storageRoot);
    lines.push(
      `- 权限（0700/0600）：${issues.length === 0 ? "全部合规" : `${issues.length} 项偏差（示例：${issues[0]!.path}）`}`,
    );
  } else {
    lines.push("- 权限：storage root 尚未创建（首次 initialize 时建立）");
  }
  const backupsCount = runtime.governance?.backups.list({}).length ?? 0;
  lines.push(`- 备份：${backupsCount} 条可恢复记录`);
  // 禁止根注册条目扫描（§7.1 规则 3：resolver 已跳过、永不生效；只读
  // 报告，绝不自动删除——可选清理留给用户）。
  if (runtime.registry) {
    try {
      const doc = runtime.registry.load();
      const forbiddenEntries = Object.values(doc.workspaces).filter((identity) =>
        forbiddenWorkspaceRootReason(identity.canonicalPath, env),
      );
      for (const identity of forbiddenEntries) {
        lines.push(
          `- ⚠ 禁止根注册条目（resolver 已跳过，不再生效）：${identity.canonicalPath}（${identity.agentName} · rev ${identity.sourceRevision}）——可选手动清理`,
        );
      }
    } catch {
      // Registry 不可读：投影一致性分支已负责报告。
    }
  }
  // 投影失配现状（只读报告；修复在 session_start 加载路径执行）。
  if (runtime.registry && runtime.resolved) {
    try {
      const doc = runtime.registry.load();
      const entry = doc.workspaces[runtime.resolved.workspaceId];
      const meta = readWorkspaceMeta(registryLayout(runtime.storageRoot), runtime.resolved.workspaceId);
      if (entry && meta) {
        lines.push(
          `- 投影一致性：Registry sourceRevision ${entry.sourceRevision} vs workspace identityRevision ${meta.identityRevision}${entry.sourceRevision === meta.identityRevision ? "（一致）" : "（失配——下次加载将触发 projection-repair）"}`,
        );
      }
    } catch (error) {
      lines.push(`- 投影一致性：Registry 不可读——${String(error)}`);
    }
  }
  lines.push("");

  // 6. 当前运行模式与确认能力。
  lines.push("## 运行模式");
  lines.push(`- mode：${runtime.host.mode} · hasUI：${runtime.host.hasUI}`);
  lines.push(
    `- 确认能力：${modeSupportsConfirmation(runtime.host.mode) && runtime.host.hasUI ? "可确认（高危操作可批准）" : "不可确认（高危操作 fail closed／转 proposal）"}`,
  );
  lines.push(`- 项目信任：${runtime.host.isProjectTrusted() ? "trusted" : "untrusted"}`);
  lines.push("");

  // 7. 最近一次写后验证和迁移状态；external-edit 事件（FR-31）。
  lines.push("## 最近事件（审计）");
  const auditDir = registryLayout(runtime.storageRoot).auditDir;
  const lastWrites = readRecentAuditEvents(auditDir, { limit: 50 }).filter((e) =>
    ["workspace-write", "master-write", "restore", "recovery-restore"].includes(e.event),
  );
  if (lastWrites.length > 0) {
    const w = lastWrites[0]!;
    lines.push(
      `- 最近写入：${w.event} @ ${w.ts}（revision ${String(w.revision ?? "?")}，hash ${tail(typeof w.hash === "string" ? w.hash : null, 16)}）——写后回读校验由原子写协议强制（§9.2）`,
    );
  } else {
    lines.push("- 最近写入：无记录");
  }
  const externalEdits = readRecentAuditEvents(auditDir, { event: "external-edit", limit: 5 });
  if (externalEdits.length > 0) {
    lines.push(`- external-edit 事件（最近 ${externalEdits.length} 条）：`);
    for (const e of externalEdits) {
      lines.push(`  - ${e.ts}：files=${JSON.stringify(e.files ?? [])} revision=${String(e.revision ?? "?")}`);
    }
  } else {
    lines.push("- external-edit 事件：无");
  }
  const migrations = readRecentAuditEvents(auditDir, { event: "migration-import", limit: 1 });
  lines.push(`- 迁移状态：${migrations.length > 0 ? `最近导入 @ ${migrations[0]!.ts}` : "无迁移记录（importer 属 Phase 8）"}`);
  lines.push("");

  if (runtime.degradedReasons.length > 0) {
    lines.push("## Degraded 原因");
    for (const reason of runtime.degradedReasons) lines.push(`- ${reason}`);
    lines.push("");
  }

  const snapshot = runtime.statusSnapshot();
  lines.push(`结论：${snapshot.health}（Agent: ${snapshot.agentName} · ${snapshot.layers} · rev ${snapshot.revision}）`);
  return lines.join("\n");
}
