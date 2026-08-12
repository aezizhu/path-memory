/**
 * Handoff Broker 集成（02-架构方案 §10.3／§10.6，03 Phase 7 Exit Gate）：
 * 以进程内 FakeExecutor 驱动完整 broker 管线（真实 store／registry／
 * 文件系统），覆盖：
 * - A→B 成功：completed＋result＋artifacts＋task.prompt 0600；
 * - accepted→failed(target-unavailable)（预检失败不 spawn）；
 * - accepted→failed(spawn-error)（不滞留 accepted、不落 cancelled(expired)）；
 * - running→failed(report-invalid)（退出 0 无有效回传；差异证据落盘）；
 * - running→failed(workspace-mismatch)（退出码 86／stderr 标记）；
 * - 非零退出 → failed(error)，绝不 completed；
 * - AbortSignal → cancelled(user-abort)（不落 failed）；
 * - timeoutMs → failed(timeout)；
 * - writeGrant：无授权剥离写工具；有效授权解锁并加入 workspace_memory；
 * - maxParallel 触顶：HandoffBusyError 且 envelope 保持 accepted。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RegistryStore } from "../../src/storage/registry/registry-store.js";
import { resolveWorkspaceOrThrow } from "../helpers/registry.js";
import { HandoffStore, HandoffTransitionError } from "../../src/collaboration/handoff-store.js";
import { HandoffBroker, HandoffBusyError } from "../../src/collaboration/broker.js";
import { DEFAULT_COLLABORATION_CONFIG } from "../../src/collaboration/collab-config.js";
import type { CollaborationConfig } from "../../src/collaboration/collab-config.js";
import {
  WORKSPACE_MISMATCH_EXIT_CODE,
  WORKSPACE_MISMATCH_MARKER,
} from "../../src/collaboration/handoff-protocol.js";
import type {
  AgentExecutionEvent,
  AgentExecutionHandle,
  AgentExecutorPort,
  AgentSpawnSpec,
} from "../../src/core/ports/agent-executor-port.js";
import type { HandoffEnvelope } from "../../src/core/domain/handoff.js";
import { readRecentAuditEvents, nowSingaporeIso } from "../../src/storage/registry/atomic-file.js";
import { registryLayout } from "../../src/storage/registry/registry-paths.js";
import { makeEnvelope } from "../unit/handoff-fixtures.js";

/** 脚本化 FakeExecutor：records spawns；kill() 触发带信号语义的退出。 */
interface FakeRun {
  /** exit 前推送的事件。 */
  readonly events?: readonly AgentExecutionEvent[];
  readonly exitCode?: number | null;
  /** true＝挂起直到 kill()（abort／timeout 用例）。 */
  readonly hang?: boolean;
  /** spawn 直接抛错（spawn-error 用例）。 */
  readonly spawnError?: string;
}

class FakeExecutor implements AgentExecutorPort {
  readonly spawns: AgentSpawnSpec[] = [];
  constructor(private readonly run: (spec: AgentSpawnSpec) => FakeRun) {}

  async spawn(spec: AgentSpawnSpec): Promise<AgentExecutionHandle> {
    const plan = this.run(spec);
    if (plan.spawnError) throw new Error(plan.spawnError);
    this.spawns.push(spec);
    let killed = false;
    let notify: (() => void) | null = null;
    const kill = async (): Promise<void> => {
      killed = true;
      notify?.();
    };
    async function* events(): AsyncGenerator<AgentExecutionEvent> {
      for (const event of plan.events ?? []) yield event;
      if (plan.hang) {
        // 挂起直到 kill()；kill 后以信号退出（exitCode null）。
        await new Promise<void>((resolve) => {
          if (killed) resolve();
          else notify = resolve;
        });
        yield { type: "exit", exitCode: null };
        return;
      }
      yield { type: "exit", exitCode: plan.exitCode ?? 0 };
    }
    return { pid: 4242, events: events(), kill };
  }
}

interface Rig {
  root: string;
  storage: string;
  wsA: string;
  wsB: string;
  idA: string;
  idB: string;
  registry: RegistryStore;
  store: HandoffStore;
  config: CollaborationConfig;
  brokerWith: (executor: AgentExecutorPort, config?: CollaborationConfig) => HandoffBroker;
}

function setup(configOverrides: Partial<CollaborationConfig> = {}): Rig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsm-handoff-broker-"));
  const storage = path.join(root, "storage");
  const wsA = path.join(root, "projects", "A");
  const wsB = path.join(root, "projects", "B");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const registry = new RegistryStore(storage);
  const idA = resolveWorkspaceOrThrow(registry, wsA).workspaceId;
  const idB = resolveWorkspaceOrThrow(registry, wsB).workspaceId;
  const config: CollaborationConfig = {
    ...DEFAULT_COLLABORATION_CONFIG,
    leaseTtlMs: 5_000,
    killGraceMs: 500,
    ...configOverrides,
  };
  const store = new HandoffStore(storage, { config });
  const brokerWith = (executor: AgentExecutorPort, cfg: CollaborationConfig = config): HandoffBroker =>
    new HandoffBroker({
      storageRoot: storage,
      store,
      config: cfg,
      executor,
      loadRegistry: () => registry.load(),
      resolverEnv: registry.env,
    });
  return { root, storage, wsA, wsB, idA, idB, registry, store, config, brokerWith };
}

/** 建一个 accepted envelope（用户确认动作由测试直接驱动 store 转换模拟）。 */
function acceptedEnvelope(rig: Rig, overrides: Parameters<typeof makeEnvelope>[0] = {}): HandoffEnvelope {
  const envelope = makeEnvelope({
    fromWorkspaceId: rig.idA,
    toWorkspaceId: rig.idB,
    successCriteria: ["target audited"],
    timeoutMs: 10_000,
    ...overrides,
  });
  rig.store.create(envelope);
  return rig.store.transition(envelope.handoffId, "accepted");
}

function goodReport(criteria: readonly string[]): AgentExecutionEvent[] {
  const body = {
    summary: "audit finished",
    verdicts: criteria.map((c) => ({ criterion: c, met: true, evidence: "README.md:1" })),
  };
  return [
    { type: "message", text: `done\n\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`` },
    { type: "usage", inputTokens: 11, outputTokens: 22 },
    { type: "stop", reason: "stop" },
  ];
}

describe("HandoffBroker（真实 store＋FakeExecutor）", () => {
  it("A→B 成功：completed＋result＋artifacts＋task.prompt 0600＋spawn 形态", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig);
      let taskFileModeAtSpawn = -1;
      const executor = new FakeExecutor((spec) => {
        const file = spec.env.PI_WSM_HANDOFF_FILE!;
        taskFileModeAtSpawn = fs.statSync(file).mode & 0o777;
        return { events: goodReport(envelope.successCriteria), exitCode: 0 };
      });
      const final = await rig.brokerWith(executor).execute(envelope.handoffId);
      assert.equal(final.status, "completed");
      assert.equal(final.statusReason, null);
      assert.equal(final.result?.summary, "audit finished");
      assert.equal(final.result?.exitCode, 0);
      assert.equal(final.result?.usage?.inputTokens, 11);
      assert.equal(final.result?.verdicts[0]?.met, true);
      // spawn 形态：目标 cwd＋环境变量元数据＋固定提示语＋只读 allowlist。
      const spec = executor.spawns[0]!;
      assert.equal(fs.realpathSync(spec.cwd), fs.realpathSync(rig.wsB));
      assert.equal(spec.env.PI_WSM_HANDOFF_ID, envelope.handoffId);
      assert.equal(spec.env.PI_WSM_EXPECTED_WORKSPACE, rig.idB);
      assert.equal(spec.env.PI_WSM_HANDOFF_DEPTH, "0");
      assert.ok(spec.instruction.includes("任务正文已由记忆扩展注入本会话上下文"));
      assert.ok(!spec.instruction.includes(envelope.task), "argv 不得携带任务正文");
      assert.deepEqual([...spec.allowedTools], ["read", "grep", "find", "ls"]);
      assert.equal(taskFileModeAtSpawn, 0o600, "任务文件必须 0600");
      // executor lease 曾写入（running 期间），终态在 terminal/。
      assert.ok(fs.existsSync(rig.store.layout.envelopePath("terminal", envelope.handoffId)));
      // 诊断附件（目标 workspace 私有）落位＋task.prompt 已移入。
      const artifacts = rig.store.artifactsDir(rig.idB, envelope.handoffId);
      assert.ok(fs.existsSync(path.join(artifacts, "events.ndjson")));
      assert.ok(fs.existsSync(path.join(artifacts, "stderr.log")));
      assert.ok(fs.existsSync(path.join(artifacts, "task.prompt")));
      assert.ok(!fs.existsSync(rig.store.layout.taskPromptPath(envelope.handoffId)));
      const dirMode = fs.statSync(artifacts).mode & 0o777;
      assert.equal(dirMode, 0o700, "artifacts 目录必须 0700");
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("预检失败（目标路径消失）→ failed(target-unavailable)，不 spawn", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig);
      fs.rmSync(rig.wsB, { recursive: true, force: true });
      const executor = new FakeExecutor(() => ({ exitCode: 0 }));
      const final = await rig.brokerWith(executor).execute(envelope.handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "target-unavailable");
      assert.equal(executor.spawns.length, 0, "预检失败绝不启动子进程");
      const audits = readRecentAuditEvents(registryLayout(rig.storage).auditDir, {
        event: "handoff-preflight-failed",
      });
      assert.equal(audits.length, 1);
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("resolver 失配（目标条目路径被指向他处）→ failed(target-unavailable)", async () => {
    const rig = setup();
    try {
      // 预检第 3 条：resolver 对 canonicalPath 解析必须命中 toWorkspaceId。
      // 人为把 B 的条目路径改成 A 的路径（B 的 canonicalPath 解析将命中 A）。
      const doc = rig.registry.load();
      rig.registry.update((current) => ({
        doc: {
          ...current,
          workspaces: {
            ...current.workspaces,
            [rig.idB]: {
              ...current.workspaces[rig.idB]!,
              canonicalPath: doc.workspaces[rig.idA]!.canonicalPath,
            },
          },
        },
        audit: [],
      }));
      const envelope = acceptedEnvelope(rig);
      const executor = new FakeExecutor(() => ({ exitCode: 0 }));
      const final = await rig.brokerWith(executor).execute(envelope.handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "target-unavailable");
      assert.equal(executor.spawns.length, 0);
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("spawn 失败 → failed(spawn-error)：不滞留 accepted、不落 cancelled(expired)", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig);
      const executor = new FakeExecutor(() => ({ spawnError: "ENOENT: pi executable missing" }));
      const final = await rig.brokerWith(executor).execute(envelope.handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "spawn-error");
      const audits = readRecentAuditEvents(registryLayout(rig.storage).auditDir, {
        event: "handoff-spawn-error",
      });
      assert.equal(audits.length, 1);
      assert.ok(String(audits[0]!.error).includes("ENOENT"));
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("退出 0 但无有效回传 → failed(report-invalid)＋差异证据（不 completed、不误判 orphaned）", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig);
      const executor = new FakeExecutor(() => ({
        events: [{ type: "message", text: "我做完了，但没有结构化回传" }],
        exitCode: 0,
      }));
      const final = await rig.brokerWith(executor).execute(envelope.handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "report-invalid");
      assert.equal(final.result, null);
      const diffPath = path.join(
        rig.store.artifactsDir(rig.idB, envelope.handoffId),
        "report-diff.json",
      );
      assert.ok(fs.existsSync(diffPath), "校验差异必须作为证据落盘");
      const diffs = JSON.parse(fs.readFileSync(diffPath, "utf-8")) as { diffs: string[] };
      assert.ok(diffs.diffs.length > 0);
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("退出码 86／stderr 标记 → failed(workspace-mismatch)", async () => {
    const rig = setup();
    try {
      const byCode = acceptedEnvelope(rig);
      const executorCode = new FakeExecutor(() => ({ exitCode: WORKSPACE_MISMATCH_EXIT_CODE }));
      const finalCode = await rig.brokerWith(executorCode).execute(byCode.handoffId);
      assert.equal(finalCode.statusReason, "workspace-mismatch");

      const byMarker = acceptedEnvelope(rig, { task: "marker variant" });
      const executorMarker = new FakeExecutor(() => ({
        events: [{ type: "stderr", chunk: `${WORKSPACE_MISMATCH_MARKER}: expected=x resolved=y\n` }],
        exitCode: 1,
      }));
      const finalMarker = await rig.brokerWith(executorMarker).execute(byMarker.handoffId);
      assert.equal(finalMarker.statusReason, "workspace-mismatch");
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("非零退出 → failed(error)，保存诊断，绝不 completed", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig);
      const executor = new FakeExecutor(() => ({
        events: [{ type: "stderr", chunk: "model exploded\n" }],
        exitCode: 3,
      }));
      const final = await rig.brokerWith(executor).execute(envelope.handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "error");
      const stderrLog = fs.readFileSync(
        path.join(rig.store.artifactsDir(rig.idB, envelope.handoffId), "stderr.log"),
        "utf-8",
      );
      assert.ok(stderrLog.includes("model exploded"));
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("用户取消（AbortSignal）→ cancelled(user-abort)，不落 failed", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig);
      const executor = new FakeExecutor(() => ({ hang: true }));
      const controller = new AbortController();
      const pending = rig
        .brokerWith(executor)
        .execute(envelope.handoffId, { abortSignal: controller.signal });
      setTimeout(() => controller.abort(), 100);
      const final = await pending;
      assert.equal(final.status, "cancelled");
      assert.equal(final.statusReason, "user-abort");
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("执行超时 → failed(timeout)（SIGTERM→SIGKILL 由 executor 承担）", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig, { timeoutMs: 200 });
      const executor = new FakeExecutor(() => ({ hang: true }));
      const final = await rig.brokerWith(executor).execute(envelope.handoffId);
      assert.equal(final.status, "failed");
      assert.equal(final.statusReason, "timeout");
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("writeGrant：无授权剥离写工具；有效授权解锁并加入 workspace_memory；过期剥离", async () => {
    const rig = setup();
    try {
      // 1) 请求了 write 但无 grant → allowlist 剥离 write。
      const noGrant = acceptedEnvelope(rig, {
        task: "write without grant",
        allowedTools: ["read", "write"],
      });
      const exec1 = new FakeExecutor((spec) => ({
        events: goodReport(rig.store.read(noGrant.handoffId).successCriteria),
        exitCode: 0,
      }));
      await rig.brokerWith(exec1).execute(noGrant.handoffId);
      assert.deepEqual([...exec1.spawns[0]!.allowedTools], ["read"]);

      // 2) 有效 grant → write 保留＋workspace_memory 注入。
      const granted = makeEnvelope({
        fromWorkspaceId: rig.idA,
        toWorkspaceId: rig.idB,
        task: "write with grant",
        allowedTools: ["read", "write"],
        successCriteria: ["written"],
        timeoutMs: 10_000,
      });
      rig.store.create(granted);
      rig.store.attachWriteGrant(granted.handoffId, {
        grantId: "g-ok",
        handoffId: granted.handoffId,
        tools: ["write"],
        issuedAt: nowSingaporeIso(),
        expiresAt: nowSingaporeIso(Date.now() + 3_600_000),
      });
      rig.store.transition(granted.handoffId, "accepted");
      const exec2 = new FakeExecutor(() => ({ events: goodReport(["written"]), exitCode: 0 }));
      await rig.brokerWith(exec2).execute(granted.handoffId);
      const tools2 = [...exec2.spawns[0]!.allowedTools];
      assert.ok(tools2.includes("write"));
      assert.ok(tools2.includes("workspace_memory"), "writeGrant 必须同步解锁 workspace_memory");

      // 3) 过期 grant → 剥离。
      const expired = makeEnvelope({
        fromWorkspaceId: rig.idA,
        toWorkspaceId: rig.idB,
        task: "write with expired grant",
        allowedTools: ["read", "write"],
        successCriteria: ["nope"],
        timeoutMs: 10_000,
      });
      rig.store.create(expired);
      rig.store.attachWriteGrant(expired.handoffId, {
        grantId: "g-old",
        handoffId: expired.handoffId,
        tools: ["write"],
        issuedAt: nowSingaporeIso(Date.now() - 7_200_000),
        expiresAt: nowSingaporeIso(Date.now() - 3_600_000),
      });
      rig.store.transition(expired.handoffId, "accepted");
      const exec3 = new FakeExecutor(() => ({ events: goodReport(["nope"]), exitCode: 0 }));
      await rig.brokerWith(exec3).execute(expired.handoffId);
      assert.deepEqual([...exec3.spawns[0]!.allowedTools], ["read"]);
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("spawn 成功后 accepted→running 转换失败：强制 kill 子进程，不泄漏（回归）", async () => {
    const rig = setup();
    try {
      const envelope = acceptedEnvelope(rig);
      // 已 spawn 的子进程句柄：kill() 被调用即置位（真实场景下杀死泄漏进程）。
      let killed = false;
      let iterated = false;
      const executor: AgentExecutorPort = {
        async spawn(): Promise<AgentExecutionHandle> {
          async function* events(): AsyncGenerator<AgentExecutionEvent> {
            iterated = true;
            yield { type: "exit", exitCode: null };
          }
          return { pid: 4242, events: events(), kill: async () => { killed = true; } };
        },
      };
      // 包装 store：模拟并发 sweep 已把 accepted 转 cancelled（或锁超时）——
      // accepted→running 抛 HandoffTransitionError。其余方法透传真实 store。
      const throwingStore = new Proxy(rig.store, {
        get(target, prop, receiver) {
          if (prop === "transition") {
            return (id: string, to: string, patch?: unknown): unknown => {
              if (to === "running") throw new HandoffTransitionError(id, "accepted", "running");
              return (target.transition as (...a: unknown[]) => unknown)(id, to, patch);
            };
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
      const broker = new HandoffBroker({
        storageRoot: rig.storage,
        store: throwingStore,
        config: rig.config,
        executor,
        loadRegistry: () => rig.registry.load(),
        resolverEnv: rig.registry.env,
      });
      await assert.rejects(
        () => broker.execute(envelope.handoffId),
        /illegal handoff transition/,
      );
      assert.ok(killed, "转换失败后必须强制 kill 已 spawn 的子进程（否则子进程泄漏、无回收路径）");
      assert.ok(!iterated, "转换在事件消费前失败：不应进入事件循环");
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });

  it("maxParallel 触顶：HandoffBusyError 且 envelope 保持 accepted", async () => {
    const rig = setup({ maxParallel: 1 });
    try {
      // 人为放置一个 running envelope 占满并发额度。
      const running = acceptedEnvelope(rig, { task: "occupier" });
      rig.store.transition(running.handoffId, "running", {
        executor: {
          pid: process.pid,
          host: os.hostname(),
          startedAt: nowSingaporeIso(),
          leaseExpiresAt: nowSingaporeIso(Date.now() + 60_000),
        },
      });
      const envelope = acceptedEnvelope(rig, { task: "queued" });
      const executor = new FakeExecutor(() => ({ exitCode: 0 }));
      await assert.rejects(
        () => rig.brokerWith(executor).execute(envelope.handoffId),
        HandoffBusyError,
      );
      assert.equal(rig.store.read(envelope.handoffId).status, "accepted");
      assert.equal(executor.spawns.length, 0);
    } finally {
      fs.rmSync(rig.root, { recursive: true, force: true });
    }
  });
});
