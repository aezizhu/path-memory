---
description: 审阅并应用待审记忆提案（workspace_memory action=promote，高危：需用户确认）
argument-hint: [proposalId]
---

用户输入：`$ARGUMENTS`

1. 若未给出 proposalId：调用 `workspace_memory` 工具，参数 `{"action": "promote"}`，列出全部待审提案（ID、标题、目标层、置信度），向用户完整展示并等待用户指定要应用哪一条。
2. 用户明确指定后：调用 `{"action": "promote", "proposalId": "<用户指定的 ID>"}`。

promote 是高危写入：必须经用户确认（权限门）才会真正落盘；确认被拒或非交互模式下 envelope 会以 denied／writes-blocked 返回——如实转告，绝不谎称已应用。汇报时引用 envelope 的 revision 与 readBackVerified。
