---
description: 初始化中央记忆结构（幂等；workspace_memory action=initialize）
---

调用 `workspace_memory` 工具（workspace-memory MCP server），参数：

```json
{"action": "initialize"}
```

该动作幂等：缺失的 Master 骨架、当前工作区记忆文件与中央 config.json 会被创建，已存在的内容零写入。完成后汇报 workspace UUID、revision 与创建结果；若 envelope 报 writes-blocked 或 unavailable，如实转告原因，不要重试绕过。
