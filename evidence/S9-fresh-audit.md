# S9 Fresh Audit：对抗审计确认 findings 与处置（Phase 9 §9.6）

- 审计时间（Asia/Singapore）：2026-08-11 23:55 +0800
- 审计范围：Phase 0–9 全部源码（重点 `src/collaboration/`、`src/storage/`、`src/adapters/pi/`），对抗式验证——每个 finding 均以独立复现脚本或探针取证，结论只来自命令退出码与落盘 artifact。
- 复验基线：修复后全量八条命令全绿（`evidence/S9-final.txt`；unit 320 ＋ integration 41 ＋ concurrency 6 ＋ security 47 ＋ e2e 16 ＝ 430，0 fail；perf PASS）。
- §9.6 退出条件判定：**0 Critical、0 High 未修复；Medium/Low 均有明确处置** → 满足。

---

## 一、已修复（High/Critical，3 项）

### F-01【Critical，已修复】handoff 数据边界绕过族（data-boundary.ts）

- **现象（三个等价类，均实证泄漏/放行）：**
  1. **大小写变体绕过**：macOS 大小写不敏感 FS 上，`decideChildRead` 对中央存储路径的大小写变体（`Workspace-Memory/...`）判 `allow:true`，实际读出受害 workspace 私有内容（`evidence/AUDIT-isolation-case-bypass.txt`，`LEAK_CONFIRMED:true`）。根因：非-native `fs.realpathSync` 在 darwin 上不归一化大小写。
  2. **bash 引用绕过**：`decideChildBash` 仅做敏感根子串匹配——相对路径（`cat ../../workspace-memory/...`）、大小写变体、未展开的 `~` 引用全部放行（`evidence/AUDIT-isolation-bash-ref-bypass.txt`：`bash_relative_to_central`／`bash_relative_to_agenthome`／`bash_case_variant` 均 `allow:true`）。
  3. **`~`／`@` 语义失配**：guard 把 `~/...` 按 cwd 拼成 `<targetRoot>/~/...`，而 Pi 工具实际展开为 homedir——`decideChildRead`/`decideChildWrite` 对指向中央存储与 agent-home（`~/.pi/agent/settings.json`）的 `~`／`@` 路径判 `allow:true`，`checkReferences` 误判 `inside`（`evidence/verifier0-boundary-tilde-probe.out`）。
- **影响**：FR-29／AC-22（handoff 子进程读他区私有记忆必须失败并审计）被三类输入变体绕过，属隔离边界失效 → Critical。
- **修复**（`src/collaboration/data-boundary.ts`）：
  - 新增 `normalizeLikePi`：与 Pi `dist/utils/paths.js` 语义逐字节对齐（剥 `@` 前缀、`~`→homedir、按 cwd 解析）；boundary 携带 `home` 保证与子进程一致展开。
  - 规范化改用 `canonicalStoragePathSync`（`fs.realpathSync.native`）——同时归一化 symlink 与大小写。
  - 规范化失败（ELOOP／EACCES 等）一律 fail-closed 拒绝。
  - `decideChildBash` 增加 token 级第二道防线：提取「像路径」的 token，逐条按子进程 cwd 展开＋native realpath 后判 `isInside`。
- **回归测试**：`tests/unit/handoff-boundary.test.ts` 新增 6 用例（`~`/`@` 读写与 references、大小写变体读、bash 相对路径、bash 大小写变体）。
- **复验**：`evidence/FIX-highcrit-verify.txt`（boundary 12/12 pass）；e2e 场景 13（真实 pi 子进程 read 被 block ＋ `handoff-path-denied` 审计新增）PASS。

### F-02【High，已修复】broker spawn 后 accepted→running 失败路径子进程泄漏（broker.ts:214）

- **现象**：spawn 成功后 `store.transition(handoffId, "running", ...)` 无 try/catch。两条真实可达失败路径——(a) 并发 sweep 把超 TTL 的 accepted 合法转 cancelled(expired) 后 transition 抛 `HandoffTransitionError`；(b) 锁等待超时抛 `HandoffLockTimeoutError`（lockStaleMs 30s > lockWaitMs 10s，他进程崩溃滞留锁时可达）——任一发生则 `handle.kill()` 无任何路径执行，子进程带着 writeGrant 解锁的写工具无界存活并继续写目标 workspace；broker 崩溃于 spawn 与 transition 之间时 envelope 留 accepted 且 executor=null，sweep 孤儿回收分支永不认领。
- **取证**：`evidence/adv-verify-0-broker-spawn-leak.md`（逐行核对源码，CONFIRMED，未能反驳）。
- **修复**（`src/collaboration/broker.ts`）：transition 包 try/catch——失败即审计 `handoff-running-transition-failed`、强制 `await handle.kill()`（kill 失败再审计 `handoff-orphan-kill-failed`）后 rethrow。
- **回归测试**：`tests/integration/handoff-broker.test.ts`「spawn 成功后 accepted→running 转换失败：强制 kill 子进程，不泄漏（回归）」。
- **复验**：`evidence/FIX-highcrit-verify.txt`（broker 12/12 pass）。

### F-03【High，已修复】sweep 派生索引修复与 transition 竞争：completed 结果丢失（handoff-store.ts）

- **现象**：旧 `sweep()` 第 1 步只持全局 `HANDOFFS_LOCK_KEY`，而 `transition()`/`renewLease()` 只持 per-handoff 锁——两锁不相交，可与 transition 的「原位写新 status → rename」两步协议交错：复制出同一 handoffId 的幽灵副本、`countRunning()` 虚高占用 maxParallel 配额、次轮 sweep 把已 completed 的 envelope 覆盖为 failed(orphaned) 且 **result 永久丢失**；另一侧 transition 遭 ENOENT rename 抛错。
- **取证**：`evidence/repro-sweep-index-lock-race.out.json`（B10-completed-overwritten-by-failed／B11-completed-result-lost 均 PASS，FINDING CONFIRMED）＋ `evidence/adversarial2-sweep-race-repro.log`（A/B 两情形实录）。
- **修复**（`src/collaboration/handoff-store.ts`）：索引修复改为逐 envelope 取 per-handoff 锁、**锁内重读原位置并复核**（目录仍不符且文件仍在原处）才 rename——与 `sweepRetention` 同一互斥协议；锁竞争超时不视为错误，下次 sweep 兜底。
- **回归测试**：`tests/concurrency/handoff-concurrency.test.ts`「sweep 索引修复持 per-handoff 锁：与 in-flight transition 互斥，不复制/覆盖 envelope（回归）」。
- **复验**：`evidence/FIX-highcrit-verify.txt`（concurrency 5/5 pass；本轮 S9-final 为 6/6）。

---

## 二、保留（Medium/Low，4 项，处置说明）

### R-01【Medium，保留】maxParallel 配额 check-then-act 竞争（broker.ts:182-185）

- **现象**：`countRunning()` 检查与后续 spawn/transition 之间无原子性，两个并发 `execute()` 均通过检查 → 实测并发 running 峰值 2 > maxParallel 1（`evidence/verify2-maxparallel-race-repro.txt`，RACE CONFIRMED）。
- **严重度理由**：maxParallel 是资源节流（§10.5），不是安全/隔离边界；突破窗口为毫秒级且需同时发起 execute；两 handoff 状态机、数据边界与结果回传均不受影响（复现中两者均正常走到终态）。
- **处置**：**保留，风险接受**。后续修复方向：在 store 层以持锁「预占位」原子递增 running 计数（acquire-slot-then-spawn），列入 backlog；不阻塞 Phase 10。

### R-02【Medium，保留】ProposalStore decide 与 TTL expire 无互斥：已隔离 proposal 可被复活（proposal-store.ts）

- **现象**：expire 已将过期 pending proposal 移入 `quarantine/` 后，一个在 expire 前完成 load 的并发 decide 继续写回 `proposals/<id>.json`，同一 proposal 同时存在于 quarantine（隔离态）与 proposals（approved 终态）（`evidence/audit-concurrency-repro-proposal-resurrect.out`，DEFECT REPRODUCED）。
- **严重度理由**：触发需 decide 与 TTL expire 在毫秒窗口交错；decide 本身是用户显式批准动作——「复活」的内容恰是用户刚批准的内容，不构成未授权写入；quarantine 副本保留、双方审计均落盘，事后可发现可裁决；不触及 Master/workspace 数据面。
- **处置**：**保留，风险接受**。后续修复方向：decide 写回前在锁内复核 pending 文件仍存在（与 F-03 同一「锁内重读复核」模式）；列入 backlog。

### R-03【Low，保留】审计行超 PIPE_BUF 截断丢失 detail 字段（atomic-file.ts:125）

- **现象**：`appendAuditLineSync` 对超过 512B 的单行整体降级为 `{ts,pid,event,truncated:true}`，`handoff-path-denied` 事件的 `attemptedPath`/`reason` 丢失（`evidence/adv1-audit-truncation-repro.txt`）。
- **严重度理由**：拒绝本身仍然执法（fail-closed 不受影响）；审计事件类型、时间、pid 保留，AC-22「产生审计记录」仍满足；整体降级是为保 O_APPEND 单行原子性（POSIX PIPE_BUF 下限 512）的显式设计权衡，非遗漏。
- **处置**：**保留，接受为设计权衡**。后续改进方向：对 detail 字段做截尾保留（前 N 字节＋`truncated` 标记）而非整体丢弃；列入 backlog。

### R-04【Low，保留】各 store 持锁期间无 renew/fencing 复核（workspace/master/registry/handoff store）

- **现象**：四个 store 以 staleMs=30s 获取锁后，临界区内从不 `renew()`/`isCurrentOwner()`（仅 `src/storage/sqlite/db.ts:806` 有 owner 复核）；理论上持有者停顿 >30s 时锁可被 stale 抢占形成双写者窗口（`evidence/adversarial-verify-2-lock-fencing.txt`）。
- **严重度理由**：临界区均为本地同步 fs 操作，正常耗时远小于 30s；触发需进程级停顿（SIGSTOP/长 GC 级别）；meta 层 CAS revision 比对构成第二道防线，stale 写回会被 revision 失配拒绝而非静默覆盖（AC-10 系列测试覆盖）。
- **处置**：**保留，风险接受**。后续改进方向：为可能长时间持锁的路径（迁移 staging 写入）增加锁内 `isCurrentOwner` 复核或周期 renew；列入 backlog。

---

## 三、结论

| 严重度 | 数量 | 状态 |
|---|---|---|
| Critical | 1（F-01） | 已修复＋回归测试＋复验绿 |
| High | 2（F-02、F-03） | 已修复＋回归测试＋复验绿 |
| Medium | 2（R-01、R-02） | 保留，处置与后续方向已明确 |
| Low | 2（R-03、R-04） | 保留，处置与后续方向已明确 |

- 修复涉及文件：`src/collaboration/data-boundary.ts`、`src/collaboration/broker.ts`、`src/collaboration/handoff-store.ts`；新增回归测试 8 个（boundary 6＋broker 1＋concurrency 1）。
- 修复后复验：`evidence/FIX-highcrit-verify.txt`（定向回归）＋ `evidence/S9-final.txt`（§7 八条命令全绿，430 tests 0 fail）。
- **fresh audit 无未修复 High/Critical，Medium/Low 均有明确处置 → Phase 9 §9.6 与 Exit Gate 对应条目满足。**
