---
description: 预览当前已注入的记忆上下文与预算占用（只读）
argument-hint: [检索查询词]
---

用户输入：`$ARGUMENTS`

1. 调用 `workspace_memory` 工具，参数 `{"action": "status"}`，取得当前 workspace、master/workspace revision 与健康状态。
2. 如给出查询词，再调用 `{"action": "search", "query": "<查询词>"}` 展示该查询会检索到的记忆条目。
3. 汇总汇报：本会话已注入的 `# Workspace Memory Context` 段落构成（逐段列出你上下文中实际存在的段标题与来源标注），加上第 1/2 步的 revision 与检索结果。

只读操作。只汇报你上下文中真实注入的内容——绝不虚构、补写或"推测"未注入的段落；若某层显示 DEGRADED，如实说明该层读取失败。
