---
description: 查看并处理 handoff 收件箱（workspace_memory action=inbox／accept，接受需用户确认）
argument-hint: [handoffId]
---

用户输入：`$ARGUMENTS`

1. 调用 `workspace_memory` 工具，参数 `{"action": "inbox"}`，列出本 workspace 的 pending handoff（ID、来源 Agent、任务摘要、成功标准），完整展示给用户。
2. 仅当用户明确选择接受某条时：调用 `{"action": "accept", "handoffId": "<用户指定的 ID>"}`。

pending→accepted 是用户专属决定（§10.6）：accept 需用户确认（权限门），绝不因为任务"看起来合理"就自行接受。确认被拒或非交互模式下如实转告 envelope 结果。
