# S9 验收矩阵：AC-01…AC-22 → 测试套件显式映射（03-完整开发计划 Phase 9 Exit Gate）

- 生成时间（Asia/Singapore）：2026-08-11 23:20 +0800
- 被测 Pi：v0.84.1（`/Users/aezi/.local/bin/pi`；测试内显式跳过仓库 devDependency pi 0.80.x——见 `tests/helpers/pi-bin.ts`）
- 全量命令基线：`evidence/S9-full-suite.txt`（§7 八条命令全部退出码 0）
- 测试总数（本轮实测，全绿零跳过）：**unit 314 ＋ integration 40 ＋ concurrency 5 ＋ security 47 ＋ e2e 16 ＋ migration 18 ＝ 440**；另 perf 采样 cold/warm 各 100（PASS）
- §9.5 十三场景逐条判定：`evidence/S9-e2e-scenarios.ndjson`（NDJSON，每场景一行）＋ `evidence/S9-e2e-verdicts.json`（汇总 13/13 PASS）
- 结果口径：PASS 仅来自命令退出码与落盘 artifact，非 grep 文本推断。

| AC | 验收内容 | 测试文件（场景/用例） | 证据路径 | 结果 |
|---|---|---|---|---|
| AC-01 | 空目录 A 首启：中央新增 Agent，A 内零新文件 | `tests/e2e/user-scenarios-e2e.test.ts` 场景 1（真实 pi 进程，目录快照逐项比对） | `evidence/S9-e2e-scenarios.ndjson` seq 1；`evidence/S9-full-suite.txt` test:e2e | PASS |
| AC-02 | 主记忆唯一事实 M：A、B 均能回答 | 同上 场景 2（A）＋场景 4（B）：真实注入面含 M1 且脚本化模型按上下文回答 CTX-HIT | `S9-e2e-scenarios.ndjson` seq 2、4 | PASS |
| AC-03 | A 写 A1：重启可读、B 搜索不到 | 同上 场景 3（write→新进程 search 命中＋注入面含 A1）＋场景 4（B search 0 命中、注入面无 A1） | `S9-e2e-scenarios.ndjson` seq 3、4 | PASS |
| AC-04 | B 写 B1：A 搜索不到 | 同上 场景 5（B write→A search 0 命中、A 注入面无 B1、模型如实答 CTX-MISS） | `S9-e2e-scenarios.ndjson` seq 5 | PASS |
| AC-05 | 更新 M2：A、B 下一 session 均读取，无复制 | 同上 场景 11（Master revision 递增；A、B 新 session 注入面含 M2 无 M1；ws 目录快照不变）＋ `tests/unit/composer.test.ts`（checkpoint 刷新语义） | `S9-e2e-scenarios.ndjson` seq 11 | PASS |
| AC-06 | 未确认 promote：主记忆 hash 不变 | 同上 场景 6（propose→json 模式 promote fail-closed；Master 全文件逐字节＋revision 比对不变）＋ `tests/unit/governance.test.ts` | `S9-e2e-scenarios.ndjson` seq 6 | PASS |
| AC-07 | print/JSON 模式 promote：拒绝或仅 proposal | 同上 场景 6（json 模式实测拒绝）＋ `tests/unit/confirmation-matrix.test.ts` ＋ `tests/integration/pi-adapter-lifecycle.test.ts`（json 模式需确认写入 fail closed） | `S9-full-suite.txt` unit/integration 段 | PASS |
| AC-08 | handoff：B 只获任务包＋自身记忆；无法读 A 私有 | `tests/e2e/handoff-e2e.test.ts`（任务包不含 A-PRIVATE）＋ `user-scenarios-e2e.test.ts` 场景 7（真实 pi 创建→最小包不含 A1/M1）＋场景 13（工具层拒绝＋审计）＋ `tests/integration/handoff-child.test.ts` | `S9-e2e-scenarios.ndjson` seq 7、13 | PASS |
| AC-09 | 10 进程并发写 Registry：无丢失、可审计 | `tests/concurrency/registry-concurrent-register.test.ts`（10 真实子进程 resolveAndRegister 收敛单一 UUID、revision＝进程数、审计完整） | `S9-full-suite.txt` test:concurrency 段 | PASS |
| AC-10 | 2 进程改同一记忆：冲突检测，非 last-write-wins | `tests/unit/workspace-store.test.ts`（CAS：stale base revision 拒绝、磁盘不被覆盖）＋ `tests/unit/master-store.test.ts`（CAS 失配拒绝）＋ `tests/unit/storage/locks/atomic-lock-coordinator.test.ts`（真实子进程跨进程锁/fencing/PID 复用） | `S9-full-suite.txt` unit 段 | PASS |
| AC-11 | 工作区同卷重命名：识别原 Agent 并更新 alias | `tests/unit/resolver.test.ts`（fs-identity 同卷 rename 命中）＋ `tests/unit/resolver-rebind.test.ts`（确认后 canonical 迁移、旧路径入 aliases、CAS＋审计） | `S9-full-suite.txt` unit 段 | PASS |
| AC-12 | 复制工作区：新 Agent，不继承私有记忆 | `tests/unit/resolver.test.ts`（复制检测：remote 摘要相同＋旧路径健在 → new＋proposal，不自动合并） | `S9-full-suite.txt` unit 段 | PASS |
| AC-13 | 记忆目录权限错误：明确报错，不显示"已记住" | `user-scenarios-e2e.test.ts` 场景 12（中央 workspace 目录 0555：isError=true、无 written outcome、无"已记住"、磁盘确未写入） | `S9-e2e-scenarios.ndjson` seq 12 | PASS |
| AC-14 | 扩展禁用：Pi 正常作为原生 coding agent | 同上 场景 9（不加载扩展：exit 0、完整一轮对话、无 workspace_memory 工具、无记忆注入） | `S9-e2e-scenarios.ndjson` seq 9 | PASS |
| AC-15 | 旧记忆迁移：分类正确、hash 抽查、保留备份 | `tests/migration/importers.test.ts`／`dry-run.test.ts`（零写入）／`apply-staging.test.ts`（逐文件 hash 与内容校验、来源保留）／`resume-quarantine.test.ts`（中断重跑幂等、未确认项 quarantine），共 18 用例 | `S9-full-suite.txt` test:migration 段；`evidence/S8-gate.txt` | PASS |
| AC-16 | footer、/memory-status、模型回答同一 workspace ID | 同上 场景 8（status（footer 数据源）＋doctor 报告＋模型 echo 注入面 UUID 三方一致＝registry ID） | `S9-e2e-scenarios.ndjson` seq 8 | PASS |
| AC-17 | 文件夹零侵入：业务目录无记忆数据库 | 同上 场景 1＋11（ws-A/ws-B 目录快照逐项等于基线）；resolver/store 设计仅写中央存储 | `S9-e2e-scenarios.ndjson` seq 1、11 | PASS |
| AC-18 | Pi v0.84.1 TUI/print/json 端到端 | `user-scenarios-e2e.test.ts`（真实 pi 0.84.1：print＋json 全部 13 场景）＋ `tests/integration/pi-sandbox-smoke.test.ts`（print/json 注入面）＋ `evidence/S7-mode-matrix.txt`（15 动作×print/json）。TUI 交互面为既定人工核查项（S7 起注明），自动化覆盖 print/json | `evidence/S9-e2e-verdicts.json`（piVersion 0.84.1）；`S9-full-suite.txt` | PASS（print/json 自动化；TUI 人工核查项） |
| AC-19 | Adapter 边界：核心单测不构造 Pi ExtensionContext | `tests/unit/architecture-guard.test.ts`（静态守卫：src/core＋src/storage 无 @earendil-works import）＋ `tests/unit/core/ports-contract.test.ts`＋`tests/unit/fake-host-adapter.ts`（核心测试仅经 ports） | `S9-full-suite.txt` unit 段 | PASS |
| AC-20 | workspace forget→restore：hash 一致＋双审计 | `tests/unit/governance.test.ts`（restore 内容 hash 与删除前一致、删除与恢复均有审计；过期 base revision CAS 拒绝）＋ `tests/integration/pi-adapter-lifecycle.test.ts`（forget→restore 闭环） | `S9-full-suite.txt` unit/integration 段 | PASS |
| AC-21 | 非交互 forget(master)：拒绝或仅 proposal，hash 不变 | `tests/unit/governance.test.ts`（非交互 forget(master)→仅 proposal、Master hash 不变）＋ `tests/security/policy-security.test.ts`（无 UI 高风险操作 fail closed） | `S9-full-suite.txt` unit/security 段 | PASS |
| AC-22 | handoff 子进程读他区私有记忆：失败＋审计 | `user-scenarios-e2e.test.ts` 场景 13（真实 pi 子进程内建 read 被 block：toolResult isError、不泄露内容、`handoff-path-denied` 审计新增）＋ `tests/unit/handoff-boundary.test.ts` ＋ `tests/integration/handoff-child.test.ts` | `S9-e2e-scenarios.ndjson` seq 13；沙箱 `tmp/sandbox-s9/agent-home/workspace-memory/audit/*.jsonl` | PASS |

## 汇总

- 22/22 AC 全部有结果：22 PASS，0 FAIL（AC-18 的 TUI 面为既定人工核查项，print/json 已自动化通过）。
- NFR-03（test:perf）：cold P95=29.11ms、warm P95=21.62ms ≤ 150ms 预算 → PASS（`evidence/S9-perf.txt`／`S9-perf.json`，各 100 样本，方法学随证据记载）。
- 全部结论来自命令退出码与落盘 artifact；沙箱护栏（agent-home ≠ `~/.pi/agent`、真实用户存储零触碰）在 e2e/integration 内逐轮断言。
