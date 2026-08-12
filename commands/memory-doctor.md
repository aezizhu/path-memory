---
description: 记忆系统体检报告（workspace_memory action=doctor）
---

调用 `workspace_memory` 工具（workspace-memory MCP server），参数：

```json
{"action": "doctor"}
```

将返回的诊断报告完整转述：存储根路径与决策来源、宿主信息、锁模式与 SQLite 可用性、config.json 状态、层级健康、投影一致性、近期审计事件（external-edit 等）、degraded 原因。只读操作。若报告指出问题，向用户解释每项的含义与建议动作，不要自行执行修复性写入。
