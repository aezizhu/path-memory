/**
 * Policy Engine（02-架构方案 §6.8 政策表，03-完整开发计划 Phase 5 工作项 2／3）。
 *
 * 纯函数决策：给定写入目标、意图与宿主模式，产出四种结论之一——
 * allow／requires-confirmation／proposal-only／deny。执行（确认、扫描、
 * 备份、CAS 写）由 GovernanceService 编排；本模块零 IO。
 */
import type { MasterFileName } from "../domain/master-memory.js";
import type { ConfirmableAction } from "../ports/confirmation-port.js";
import type { HostMode } from "../ports/host-context-port.js";
import { modeSupportsConfirmation } from "../ports/host-context-port.js";
import { trustedEventAllowsContentWrite } from "./write-intent.js";
import type { WriteIntent } from "./write-intent.js";

/** 写入目标分类（§6.8 政策表行）。 */
export type WriteTarget =
  | { readonly layer: "master"; readonly file: MasterFileName }
  | { readonly layer: "workspace"; readonly file: "MEMORY.md" | "DECISIONS.md" }
  /** daily／proposals：模型可自主写入层（须过 scanner＋"模型生成、未验证"标注）。 */
  | { readonly layer: "workspace-daily" }
  | { readonly layer: "workspace-proposal" };

/** 变更形态：append 只增不删；overwrite／delete 触发"必须确认并备份"。 */
export type MutationKind = "append" | "overwrite" | "delete";

export type PolicyDecision =
  | { readonly decision: "allow"; readonly backupRequired: boolean }
  | {
      readonly decision: "requires-confirmation";
      readonly action: ConfirmableAction;
      readonly backupRequired: boolean;
    }
  | { readonly decision: "proposal-only"; readonly reason: string }
  | { readonly decision: "deny"; readonly reason: string };

export interface WriteAuthorizationRequest {
  readonly target: WriteTarget;
  readonly intent: WriteIntent;
  readonly mutation: MutationKind;
  readonly mode: HostMode;
}

/** §6.8 政策表的写入行判定。 */
export function authorizeWrite(request: WriteAuthorizationRequest): PolicyDecision {
  const { target, intent, mutation, mode } = request;

  // 受信系统事件：封闭枚举＋按事件类型限定写入范围（FR-30）。
  if (intent.kind === "trusted-system-event") {
    if (target.layer === "master" || target.layer === "workspace") {
      if (!trustedEventAllowsContentWrite(intent.event)) {
        return {
          decision: "deny",
          reason:
            intent.event.type === "migration-import"
              ? "migration-import 事件缺少用户确认映射／staging 校验／来源 hash，按 §15.2 落 quarantine 或 proposal"
              : `受信系统事件 '${intent.event.type}' 只允许写结构化元数据；` +
                "模型自由文本一律进入 proposals／daily 并标注模型生成未验证（FR-30）",
        };
      }
      // 迁移器导入：确认发生在 §15.3 映射确认步骤，写入本身直接放行；
      // 覆盖／删除仍需备份（§9.3）。
      return { decision: "allow", backupRequired: mutation !== "append" };
    }
    // daily／proposal 层的结构化摘要写入（handoff 结果摘要等）允许。
    return { decision: "allow", backupRequired: false };
  }

  // 模型自主：长期层一律只落 proposal；daily／proposal 层允许（过 scanner）。
  if (intent.kind === "model-autonomous") {
    if (target.layer === "workspace-daily" || target.layer === "workspace-proposal") {
      return { decision: "allow", backupRequired: false };
    }
    return {
      decision: "proposal-only",
      reason: "模型自主调用不得直接写长期记忆；已转为待确认 proposal（§6.8／§11.4）",
    };
  }

  // 已批准 proposal：确认已在批准环节完成（diff＋confirm），写入放行；
  // 覆盖／删除类仍强制备份（§9.3）。
  if (intent.kind === "approved-proposal") {
    return { decision: "allow", backupRequired: mutation !== "append" };
  }

  // 明确用户记忆意图（explicit-user-request）。
  if (target.layer === "master") {
    // 写 Master 必须确认（§6.8），非交互模式由确认层 fail closed。
    return {
      decision: "requires-confirmation",
      action: mutation === "delete" ? "delete" : "write-master",
      backupRequired: true,
    };
  }
  if (target.layer === "workspace") {
    if (mutation === "append") {
      return { decision: "allow", backupRequired: false };
    }
    // 删除／覆盖必须确认并备份（§6.8）。
    if (!modeSupportsConfirmation(mode)) {
      return {
        decision: "deny",
        reason: `非交互模式（${mode}）不得执行需确认的${mutation === "delete" ? "删除" : "覆盖"}操作（fail closed）`,
      };
    }
    return {
      decision: "requires-confirmation",
      action: mutation === "delete" ? "forget-workspace" : "overwrite",
      backupRequired: true,
    };
  }
  return { decision: "allow", backupRequired: false };
}
