---
description: 删除指定记忆内容（workspace_memory action=forget，高危：展示 diff 并需用户确认）
argument-hint: <layer> <file> <要删除的内容描述>
---

用户输入：`$ARGUMENTS`

1. 先用 `{"action": "read", "layer": "<层>", "file": "<文件>"}` 读出当前内容，和用户确认到底要删除哪些行/段。
2. 用户明确后调用：

```json
{"action": "forget", "layer": "<master|workspace|daily>", "file": "<文件名>", "content": "<删除后的完整剩余内容>", "reason": "<为什么删除>"}
```

forget 是高危删除：会展示 diff 并要求用户确认（权限门），同锁期自动备份。`reason` 必填进审计。确认被拒即未删除——如实转告。绝不在用户没有明确指示删除目标时自行发起。
