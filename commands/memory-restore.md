---
description: 从备份恢复记忆（workspace_memory action=restore，高危：需用户确认）
argument-hint: [backupId]
---

用户输入：`$ARGUMENTS`

1. 若未给出 backupId：调用 `workspace_memory` 工具，参数 `{"action": "restore"}`，列出可恢复备份（ID、时间、来源文件），向用户展示并等待指定。
2. 用户明确指定后：调用 `{"action": "restore", "backupId": "<用户指定的 ID>"}`。

restore 会覆盖当前内容，属高危写入：需用户确认（权限门），恢复前会再备份当前状态。确认被拒或失败时如实转告 envelope 的 outcome/error，绝不谎称已恢复。
