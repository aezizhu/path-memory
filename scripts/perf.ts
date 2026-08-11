/**
 * test:perf 占位（NFR-03）。
 *
 * 正式实现在 Phase 9：冷/热启动各采样 >=100 次 session_start + before_agent_start
 * 的本地处理耗时（不含模型调用），输出 P50/P95 并对照 150ms 预算。
 * 当前仅保证 npm script 可运行。
 */
console.log("test:perf placeholder — real NFR-03 sampling lands in Phase 9");
