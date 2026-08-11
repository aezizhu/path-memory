/**
 * E2E 用"假 pi 子进程"（handoff-e2e.test.ts 专用）：
 * 模拟 `pi --mode json -p --no-session` 的 NDJSON stdout 行为，
 * 但完整走真实的 broker→spawn→env→任务文件→回传→退出码管线。
 *
 * 行为经 PI_WSM_TEST_BEHAVIOR 选择：
 * - success（默认）：读取 PI_WSM_HANDOFF_FILE 任务包，抽出"回传要求"
 *   中的 json 模板，把 met 全部置 true 后按 message_end NDJSON 回传，exit 0；
 * - hang-ignore-sigterm：忽略 SIGTERM 长眠（验证 SIGTERM→SIGKILL fallback）；
 * - bad-report：exit 0 但不输出结构化回传（report-invalid 路径）。
 */
import fs from "node:fs";

const behavior = process.env.PI_WSM_TEST_BEHAVIOR ?? "success";
const taskFile = process.env.PI_WSM_HANDOFF_FILE ?? "";

process.stderr.write(`fake-pi-child cwd=${process.cwd()} handoff=${process.env.PI_WSM_HANDOFF_ID}\n`);

function emit(event: unknown): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

if (behavior === "hang-ignore-sigterm") {
  process.on("SIGTERM", () => {
    process.stderr.write("SIGTERM ignored by stubborn child\n");
  });
  setInterval(() => {}, 10_000);
} else if (behavior === "bad-report") {
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "我说做完了但没有给回传" }],
      usage: { input: 1, output: 2 },
      stopReason: "stop",
    },
  });
  process.exit(0);
} else {
  // success：从任务包提取回传模板（验证 0600 任务文件真实可达）。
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
  const report = {
    summary: "task done by fake child",
    verdicts: template.verdicts.map((v) => ({
      criterion: v.criterion,
      met: true,
      evidence: "fixture-evidence README.md:1",
    })),
  };
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: `完成。\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`` },
      ],
      usage: { input: 100, output: 200 },
      stopReason: "stop",
    },
  });
  process.exit(0);
}
