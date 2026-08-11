/**
 * 测试专用 dump 扩展（仅沙箱冒烟加载，绝不生产安装）。
 *
 * 以第二个 `-e` 加载（顺序在被测扩展之后），把真实 Pi 进程内的注册面与
 * 链式 system prompt 落盘，供测试断言"真实 system context"（03 Phase 6：
 * 不能只 pi list）。event.systemPrompt 反映此前 handler 的链式修改。
 */
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function dumpContext(pi: ExtensionAPI): void {
  const out = process.env.PI_WSM_TEST_DUMP;
  if (!out) return;
  pi.on("session_start", async (_event, ctx) => {
    fs.writeFileSync(
      `${out}.session.json`,
      JSON.stringify(
        {
          cwd: ctx.cwd,
          mode: ctx.mode,
          hasUI: ctx.hasUI,
          tools: pi.getActiveTools(),
          commands: pi.getCommands().map((c) => c.name),
        },
        null,
        2,
      ),
    );
  });
  pi.on("before_agent_start", async (event) => {
    fs.writeFileSync(`${out}.prompt.txt`, event.systemPrompt);
  });
}
