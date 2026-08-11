/**
 * composer／budget 测试共用 fixtures：纯内存构造 MasterMemory／WorkspaceMemory
 * 快照（composer 是纯函数，预算与模板测试不需要真实文件系统）。
 */
import { asWorkspaceId } from "../../src/core/domain/ids.js";
import type { WorkspaceId } from "../../src/core/domain/ids.js";
import type { ManagedFileSnapshot, MasterMemory } from "../../src/core/domain/master-memory.js";
import type { WorkspaceMemory } from "../../src/core/domain/workspace-memory.js";
import { sha256Hex } from "../../src/storage/registry/atomic-file.js";

export const FIXED_WORKSPACE_ID: WorkspaceId = asWorkspaceId(
  "12345678-1234-4123-8123-123456789abc",
)!;

function snap(fileName: string, content: string): ManagedFileSnapshot {
  return { fileName, content, hash: sha256Hex(content), mtimeMs: 1_754_000_000_000 };
}

export interface MasterFixtureInput {
  readonly revision?: number;
  readonly baseIdentity?: string;
  readonly user?: string;
  readonly principles?: string;
  readonly memory?: string;
}

export function makeMaster(input: MasterFixtureInput = {}): MasterMemory {
  const baseIdentity = snap("BASE_IDENTITY.md", input.baseIdentity ?? "# Base Identity\n默认身份基线。");
  const user = snap("USER.md", input.user ?? "# User\n用户资料。");
  const principles = snap("PRINCIPLES.md", input.principles ?? "# Principles\n不保存 secret。");
  const memory = snap("MEMORY.md", input.memory ?? "# Master Memory\n跨项目知识。");
  return {
    manifest: {
      schemaVersion: 1,
      revision: input.revision ?? 3,
      hashes: {
        "BASE_IDENTITY.md": baseIdentity.hash,
        "USER.md": user.hash,
        "PRINCIPLES.md": principles.hash,
        "MEMORY.md": memory.hash,
      },
      updatedAt: "2026-08-11T16:00:00+08:00",
    },
    baseIdentity,
    user,
    principles,
    memory,
  };
}

export interface WorkspaceFixtureInput {
  readonly workspaceId?: WorkspaceId;
  readonly revision?: number;
  readonly identityRevision?: number;
  readonly identity?: string;
  readonly memory?: string;
  readonly decisions?: string;
}

export function makeWorkspace(input: WorkspaceFixtureInput = {}): WorkspaceMemory {
  const workspaceId = input.workspaceId ?? FIXED_WORKSPACE_ID;
  const identity = snap("IDENTITY.md", input.identity ?? "# Agent\nboard-agent，硬件部署。");
  const memory = snap("MEMORY.md", input.memory ?? "# Workspace Memory\n项目事实。");
  const decisions = snap("DECISIONS.md", input.decisions ?? "# Decisions\n2026-08-11 决定 X。");
  return {
    workspaceId,
    meta: {
      schemaVersion: 1,
      workspaceId,
      revision: input.revision ?? 12,
      identityRevision: input.identityRevision ?? 1,
      hashes: {
        "IDENTITY.md": identity.hash,
        "MEMORY.md": memory.hash,
        "DECISIONS.md": decisions.hash,
      },
      agentName: "board-agent",
      displayName: "Board Agent",
      publicRole: "Hardware deployment",
      state: "active",
      createdAt: "2026-08-11T16:00:00+08:00",
      updatedAt: "2026-08-11T16:00:00+08:00",
    },
    identity,
    memory,
    decisions,
    daily: [],
    proposalIds: [],
  };
}
