/**
 * workspace-memory stdio MCP server 入口——CC-3 桩（CC adapter 计划
 * §文件树：.mcp.json 先接线到本入口，CC-3 实现 17 动作工具面＋
 * CcConfirmation gate-token 消费）。
 *
 * 诚实失败：真实工具面落地前被启动时，向 stderr 说明并以非零码退出。
 * 绝不伪造一个"看起来在工作"的空 MCP endpoint（CLAUDE.md：never fake
 * functionality）——静默空 server 会让 `workspace_memory` 调用看似可用
 * 实则永远失败，比明确缺席更糟。
 *
 * 入口守卫：仅作为进程直接入口时才拒绝并退出；被 import（测试／类型
 * 消费）零副作用。
 */
import fs from "node:fs";
import { isDirectEntry } from "./cc-hook-io.js";

if (isDirectEntry(import.meta.url)) {
  fs.writeSync(
    2,
    "path-memory mcp-server: not implemented yet（CC-3 落地 workspace_memory 工具面）；" +
      "拒绝伪造空 MCP endpoint，进程以非零码退出。\n",
  );
  process.exit(1);
}
