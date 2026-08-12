---
description: 创建或查询跨 Agent handoff（workspace_memory action=handoff）
argument-hint: <目标 Agent> <任务描述> ｜ <handoffId>
---

用户输入：`$ARGUMENTS`

- **查询**：若输入是 handoff ID，调用 `{"action": "handoff", "handoffId": "<id>"}`，汇报该 envelope 状态（仅 from/to workspace 可读）。
- **创建**：整理出最小任务包后调用：

```json
{"action": "handoff", "to": "<workspace UUID 或唯一公开 Agent 名>", "task": "<任务正文>", "context": "<最小必要上下文摘要>", "successCriteria": ["<可判定的成功标准，至少一条>"]}
```

先用 `{"action": "agents"}` 确认目标存在且名称唯一。工具面创建的 handoff 一律落 pending——执行（accepted）必须由用户经 /memory-inbox 确认触发，不要自行接受。汇报 handoff ID 与状态。
