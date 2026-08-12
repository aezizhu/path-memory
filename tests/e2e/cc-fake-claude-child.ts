/**
 * E2E 用"假 claude 子进程"（cc-handoff-e2e.test.ts 专用）：
 * 模拟 `claude -p --output-format stream-json --verbose` 的 NDJSON stdout
 * 行为（system/init → assistant tool_use → user tool_result → assistant
 * 终稿 → result 终局行），但完整走真实的 CcAgentExecutor→broker→spawn→
 * env→0600 任务文件→回传→退出码管线。
 *
 * 行为经 PI_WSM_TEST_BEHAVIOR 选择：
 * - success（默认）：读取 PI_WSM_HANDOFF_FILE 任务包（证明 0600 任务文件
 *   真实可达），抽出"回传要求"中的 json 模板，met 全置 true 后经
 *   assistant＋result 双通道回传，exit 0；
 * - hang-ignore-sigterm：忽略 SIGTERM 长眠（验证 SIGTERM→SIGKILL fallback）；
 * - mismatch：模拟目标侧绑定校验失败——stderr 输出
 *   PI_WSM_WORKSPACE_MISMATCH 标记后非零退出（CC 子进程无退出码 86 通道，
 *   broker 认 stderr 标记）。
 */
import fs from "node:fs";

const behavior = process.env.PI_WSM_TEST_BEHAVIOR ?? "success";
const taskFile = process.env.PI_WSM_HANDOFF_FILE ?? "";

process.stderr.write(
  `fake-claude-child cwd=${process.cwd()} handoff=${process.env.PI_WSM_HANDOFF_ID}\n`,
);

function emit(event: unknown): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

if (behavior === "hang-ignore-sigterm") {
  process.on("SIGTERM", () => {
    process.stderr.write("SIGTERM ignored by stubborn child\n");
  });
  setInterval(() => {}, 10_000);
} else if (behavior === "mismatch") {
  process.stderr.write(
    `PI_WSM_WORKSPACE_MISMATCH: expected=${process.env.PI_WSM_EXPECTED_WORKSPACE} resolved=null\n`,
  );
  process.exit(2);
} else {
  // success：从任务包提取回传模板（验证 0600 任务文件真实可达）。
  emit({ type: "system", subtype: "init", session_id: "fake-session", tools: [] });
  const packet = fs.readFileSync(taskFile, "utf-8");
  const fence = /```json\n([\s\S]*?)\n```/.exec(packet);
  if (!fence) {
    process.stderr.write("task packet missing reportBack template\n");
    process.exit(9);
  }
  const template = JSON.parse(fence[1]!) as {
    summary: string;
    verdicts: Array<{ criterion: string; met: boolean; evidence: string }>;
  };
  // 一次 Read 工具调用往返：tool_use 登记 id→name，tool_result 经表还原
  // （events.ndjson 里应出现 toolName:"Read" 的 tool-result 事件）。
  emit({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "先读任务相关文件。" },
        { type: "tool_use", id: "toolu_e2e_01", name: "Read", input: { file_path: "README.md" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 40, output_tokens: 12 },
    },
    session_id: "fake-session",
  });
  emit({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_e2e_01", content: "file body", is_error: false },
      ],
    },
    session_id: "fake-session",
  });
  const report = {
    summary: "task done by fake claude child",
    verdicts: template.verdicts.map((v) => ({
      criterion: v.criterion,
      met: true,
      evidence: "fixture-evidence README.md:1",
    })),
  };
  const finalText = `完成。\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\``;
  emit({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text: finalText }],
      stop_reason: "end_turn",
      usage: { input_tokens: 60, output_tokens: 88 },
    },
    session_id: "fake-session",
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 120,
    num_turns: 2,
    result: finalText,
    session_id: "fake-session",
    total_cost_usd: 0.01,
    usage: { input_tokens: 100, output_tokens: 200 },
  });
  process.exit(0);
}
