# 对抗验证 #0：broker.ts spawn 后 accepted→running 失败路径子进程泄漏

结论：CONFIRMED（未能反驳）。

## 逐点核对（源码行号为准，2026-08-11）

1. **broker.ts:214 `store.transition(handoffId, "running", ...)` 无 try/catch**
   - broker.ts:212-221：spawn 成功后直接调用，外层无任何 catch；execute() 抛出后
     handle.kill() 无任何路径执行（onAbort 定义于 :237、timeoutTimer 设于 :247，均在其后）。

2. **(a) 并发 sweep 可合法把 accepted 转 cancelled(expired)**
   - handoff-store.ts:484-493：`pending || accepted` 且 `now - createdAt > pendingTtlHours` →
     `transition(id, "cancelled", {statusReason:"expired"})`。TTL 基于 createdAt 而非 acceptedAt，
     accept 后长时间才 execute（或 accept 恰在 TTL 边界）时窗口真实存在。
   - handoff.ts:138-144 转换表：`accepted: ["running","failed","cancelled"]`（sweep 合法）、
     `cancelled: []`（终态）。sweep 赢得竞争后 broker 的 accepted→running 命中
     handoff-store.ts:343-344 抛 HandoffTransitionError。

3. **(b) 锁等待超时可抛 HandoffLockTimeoutError**
   - handoff-store.ts:187-201 acquire()：lockWaitMs 默认 10_000，超时 throw（:198）。
     lockStaleMs=30_000 > lockWaitMs，另一进程持锁崩溃后锁滞留可达 30s，超时真实可达。
   - transition() 经 withLock（:339）调用 acquire，异常向上传播到 broker.ts:214。

4. **executor 不自杀不限时**
   - pi-agent-executor.ts:136-223：spec.timeoutMs 被完全忽略（超时仅由 broker 的
     timeoutTimer 执行，而该 timer 在 :247 才设置）；abortSignal 仅用户中止时触发。
     故 transition 抛出后子进程无界存活。写工具经 effectiveAllowlist（broker.ts:146-161）
     在 spawn 时已解锁并传入 argv，子进程持有写权限继续写目标 workspace。

5. **broker 崩溃于 spawn 与 transition 之间 → 永久无人认领**
   - executor pid 仅在 running 转换的 patch 中写入（broker.ts:215-220）；崩溃时 envelope
     留 accepted 且 executor=null。
   - sweep 孤儿回收分支 handoff-store.ts:496：`status === "running" && envelope.executor`
     才核验 pid——accepted 分支（:484）只做 TTL cancel，从不杀进程（也不知道 pid）。
   - node spawn 未 detached，但 POSIX 下父进程死亡不杀子进程；子进程仅在向已关闭
     stdout 管道写入时才可能 EPIPE，不构成可靠回收。

6. **调用方无补偿清理**
   - adapters/pi/commands.ts:628-638：catch 仅 ctx.ui.notify 报错并 return，无 kill
     （调用方也拿不到 handle）。

## 与 finding 描述的偏差

无实质偏差。唯一注记：情形 (a)/(b) 的时间窗口较窄（spawn 完成到 transition 之间
毫秒级），但 (b) 的锁滞留（30s stale > 10s wait）与 (a) 的 createdAt-TTL 边界都是
可达状态，且崩溃情形 (5) 不依赖窄窗口。修复方向（spawn 前先转换/占位，或对
transition 失败路径强制 `await handle.kill()`）与代码结构相符。
