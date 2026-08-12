---
description: 当前 Agent、层级、revision 与健康状态（workspace_memory action=status）
---

调用 `workspace_memory` 工具（workspace-memory MCP server），参数：

```json
{"action": "status"}
```

将返回 envelope 以要点汇报：Agent 名、workspace UUID 与匹配方式（matchedBy）、rootPath、层级（layers）、master／workspace revision、健康状态、运行模式与确认能力、写路径封锁与 degraded 原因（如有）。只读操作，不要执行任何写入。
