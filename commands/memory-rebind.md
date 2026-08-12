---
description: 确认工作区移动后的重绑定（workspace_memory action=rebind，高危：需用户确认）
argument-hint: [newPath]
---

用户输入：`$ARGUMENTS`

当工作区命中同卷移动（fs-identity）时，记忆系统会封锁写入并要求 rebind 确认。调用 `workspace_memory` 工具：

```json
{"action": "rebind", "newPath": "<可选：新路径；缺省取当前解析路径>"}
```

rebind 是高危身份操作：把既有 workspace UUID 绑定到新路径（需用户确认，权限门）。执行前向用户复述旧路径 → 新路径的变化；确认被拒即维持封锁状态——如实转告，绝不静默新建 workspace 代替。
