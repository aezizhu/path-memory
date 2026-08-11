/**
 * Scanner 门禁与 override 边界（03-完整开发计划 Phase 5 工作项 12，
 * 02-架构方案 §6.8）：
 *
 * - 全部写入正文过 scanContentDetailed；
 * - secret／credential 命中硬拒绝，无 override 路径；
 * - override 仅限交互模式（tui／rpc）下由用户针对注入启发式误报逐条
 *   执行，每条经 ConfirmationPort 确认并写 `scanner-override` 审计；
 * - 模型不可调用 override：actor ≠ "user" 时即使宿主可确认也一律拒绝
 *  （工具层不会把 override 暴露为模型动作，此处为纵深防御）。
 */
import {
  scanContentDetailed,
} from "../../storage/markdown/content-scanner.js";
import type { ScanFinding, ScannerConfig } from "../../storage/markdown/content-scanner.js";
import { appendAuditLineSync, sha256Hex } from "../../storage/registry/atomic-file.js";
import type { ConfirmationPort } from "../ports/confirmation-port.js";
import type { HostContextPort } from "../ports/host-context-port.js";
import { modeSupportsConfirmation } from "../ports/host-context-port.js";

/** 门禁调用主体（override 权限判定用）。 */
export type ScanActor = "user" | "model" | "system";

export interface ScannerGateRequest {
  readonly content: string;
  readonly host: HostContextPort;
  readonly confirmation: ConfirmationPort;
  readonly auditDir: string;
  readonly config?: ScannerConfig;
  readonly actor: ScanActor;
  /** true＝用户明确请求对启发式误报发起 override 流程。 */
  readonly requestOverride?: boolean;
  /** 审计定位信息（目标层／文件）。 */
  readonly targetLabel: string;
}

export interface ScannerGateResult {
  readonly allowed: boolean;
  readonly findings: readonly ScanFinding[];
  /** 经用户逐条确认 override 的 finding id。 */
  readonly overriddenIds: readonly string[];
  readonly error: string | null;
}

export async function applyScannerGate(request: ScannerGateRequest): Promise<ScannerGateResult> {
  const findings = scanContentDetailed(request.content, request.config);
  if (findings.length === 0) {
    return { allowed: true, findings, overriddenIds: [], error: null };
  }

  // secret 命中：硬拒绝，无 override 路径（§6.8）。
  const secrets = findings.filter((f) => !f.overridable);
  if (secrets.length > 0) {
    return {
      allowed: false,
      findings,
      overriddenIds: [],
      error:
        `blocked by content scanner (no override): ${secrets.map((f) => f.id).join(", ")}；` +
        "secret／credential 不得持久化到记忆，请使用安全凭证存储",
    };
  }

  // 仅剩注入启发式命中：默认拒绝；仅用户在交互模式下可逐条 override。
  if (request.requestOverride !== true) {
    return {
      allowed: false,
      findings,
      overriddenIds: [],
      error: `blocked by content scanner: ${findings.map((f) => f.id).join(", ")}`,
    };
  }
  if (request.actor !== "user") {
    return {
      allowed: false,
      findings,
      overriddenIds: [],
      error: "scanner override 仅限用户发起；模型不可调用 override（§6.8）",
    };
  }
  if (!modeSupportsConfirmation(request.host.mode) || !request.host.hasUI) {
    return {
      allowed: false,
      findings,
      overriddenIds: [],
      error: `scanner override 仅限交互模式；当前模式 ${request.host.mode} fail closed`,
    };
  }

  // 逐条确认；任何一条未获批准即整体拒绝。每条批准写独立审计。
  const overriddenIds: string[] = [];
  for (const finding of findings) {
    const decision = await request.confirmation.confirm({
      action: "scanner-override",
      title: `Override scanner finding '${finding.id}'?`,
      detail:
        `${finding.message}\n目标：${request.targetLabel}\n` +
        "确认此命中为误报后内容才会写入。",
      diff: null,
    });
    if (decision.outcome !== "approved") {
      return {
        allowed: false,
        findings,
        overriddenIds,
        error: `scanner override 未获批准（${finding.id}）`,
      };
    }
    overriddenIds.push(finding.id);
    appendAuditLineSync(request.auditDir, {
      event: "scanner-override",
      findingId: finding.id,
      category: finding.category,
      target: request.targetLabel,
      contentHash: sha256Hex(request.content),
      decidedBy: "user",
      mode: request.host.mode,
    });
  }
  return { allowed: true, findings, overriddenIds, error: null };
}
