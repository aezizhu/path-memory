---
description: 列出可协作的公开 Agent（workspace_memory action=agents）
---

调用 `workspace_memory` 工具（workspace-memory MCP server），参数：

```json
{"action": "agents"}
```

以表格或列表汇报每个公开 Agent 的名称、publicRole 与 workspace UUID。只读操作；跨 workspace 私有记忆不可读（§6.8），不要尝试读取其他 Agent 的记忆内容。
