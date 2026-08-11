/**
 * 写入意图三类（03-完整开发计划 Phase 5 工作项 2，02-架构方案 §6.8，
 * 01-需求文档 FR-30）。
 *
 * 长期写入（MEMORY.md／DECISIONS.md／master 内容文件）至少需要：
 * 用户明确记忆意图、用户确认的 proposal、或受信系统事件（封闭枚举）。
 * 模型自主调用不属于上述任何一类——只能落 proposal／daily（§11.4）。
 */

/**
 * 受信系统事件封闭枚举（FR-30）。写入范围按事件类型限定：
 * - `migration-import`：允许写记忆内容正文，但仅限用户已确认映射的来源
 *   内容、逐条携带来源与 hash，且经 §15.3 流程（dry-run → 确认映射 →
 *   staging → 校验）执行；
 * - `handoff-state-transition`／`system-recovery`：只允许写结构化元数据
 *  （状态、退出码、hash、usage、revision、时间戳），模型自由文本不得经
 *   这两类通道进入长期记忆。
 */
export type TrustedSystemEvent =
  | {
      readonly type: "migration-import";
      /** 用户已确认映射（§15.3 dry-run → 确认）；false 即无效事件。 */
      readonly mappingConfirmedByUser: boolean;
      /** staging 写入＋校验已完成；false 即无效事件。 */
      readonly stagedAndValidated: boolean;
      /** 逐条来源标识（源文件路径等）。 */
      readonly sourceRef: string;
      /** 逐条内容 hash（`sha256:...`）。 */
      readonly itemHash: string;
    }
  | {
      readonly type: "handoff-state-transition";
      readonly handoffId: string;
    }
  | {
      readonly type: "system-recovery";
      /** 恢复原因（manifest 重建、外部编辑 revision bump 等）。 */
      readonly recoveryKind: "manifest-rebuild" | "index-rebuild" | "external-edit" | "backup-restore";
    };

/** 写入意图（前三类合法进入长期记忆；model-autonomous 只产 proposal）。 */
export type WriteIntent =
  | {
      readonly kind: "explicit-user-request";
      /** 用户原话／指令摘要（审计与政策判定依据）。 */
      readonly reason: string;
    }
  | {
      readonly kind: "approved-proposal";
      readonly proposalId: string;
    }
  | {
      readonly kind: "trusted-system-event";
      readonly event: TrustedSystemEvent;
    }
  | {
      readonly kind: "model-autonomous";
      readonly reason: string;
    };

/**
 * 受信系统事件是否允许写"记忆内容正文"（markdown 长期文件）。
 * FR-30：仅迁移器导入（已确认映射＋staging 校验＋逐条来源 hash）允许；
 * 其余两类只能写结构化元数据，绝不经内容写入通道。
 */
export function trustedEventAllowsContentWrite(event: TrustedSystemEvent): boolean {
  if (event.type !== "migration-import") return false;
  return (
    event.mappingConfirmedByUser === true &&
    event.stagedAndValidated === true &&
    event.sourceRef.length > 0 &&
    event.itemHash.startsWith("sha256:")
  );
}
