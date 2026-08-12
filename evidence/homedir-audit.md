# Home-Directory Workspace Isolation — Final Audit (homedir)

日期：2026-08-13（Asia/Singapore, UTC+8）
范围：禁止根规则（家目录/文件系统根永不作为工作区或捕获祖先）、仅 Master 模式、FR-03 非抢先引导、文档 v1.9。
复核方式：发布收尾者独立读源码 + 全量测试套件重跑（结果见 evidence/homedir-final.txt）。

## 背景（已确认的生产 bug）

用户曾在家目录 `~` 直接运行 pi，cwd-fallback 将 `/Users/aezi` 注册为工作区
（agentName "aezi"，publicRole 空，rev 0）。解析规则"最近已注册祖先优先"
使 `~/Desktop/website` 及未来 `~` 下所有新目录被吞进该条目——共享同一份
记忆、拿不到自己的身份（footer 显示 "Agent: aezi · rev 0" 而非 "website"），
构成 G3 隔离违反。

## Findings 与处置

### F1（已修）解析器缺少禁止根规则 — commit c1d7498

- `src/core/services/resolver.ts`：新增 `forbiddenWorkspaceRootReason(p, env)`
  谓词（恰等于 `env.homedir()` 的 canonical 形态 → "home-directory"；
  `path.parse(p).root === p`（`/`、盘符根、UNC 根）→ "filesystem-root"）。
  - 第 1 步 canonicalize 之后、exact 匹配之前早退：cwd 为禁止根 →
    `{ kind: "no-workspace" }`，不触达任何注册条目、不写 lastSeenAt。
  - canonicalPath 命中禁止根的注册条目在 exact 后续的祖先匹配（L119）、
    fs-identity（L142）、rebind 候选（L205）全部跳过；git-root 为禁止根时
    忽略并回退 canonical cwd（L164）。
  - 效果：stale `/Users/aezi` 条目在解析层面自动失效（inert），
    `~/Desktop/website` 等 home 子目录各自解析为独立工作区，**零生产
    store 改动**。
- 仅 Master 模式（`src/adapters/shared/runtime.ts`、`composer.ts`）：
  cwd 为禁止根时无人格、零注册（workspaces.json 不创建）、composer 渲染
  静态 "Workspace: NONE"（非 degraded），statusline 显示
  `Agent: (master-only) · memory master-only(no-workspace) · rev 0`。
  工作区级 action 显式报 master-only 错误。
- doctor（`src/adapters/shared/doctor-report.ts` L139-146）：对 Registry 中
  canonicalPath 命中禁止根的条目输出"⚠ 禁止根注册条目（resolver 已跳过，
  不再生效）…可选手动清理"，绝不自动删除。

### F2（已修）master-only 下 master 层写入被误封禁 — commit 6b9a2e1

工具面在检查目标 layer 之前断言工作区绑定，导致 master-only 会话中
write/propose/promote/forget(master) 全部失败，而注入的引导仍指示模型写
master 记忆。修复：master 层 action 豁免工作区绑定，无来源工作区的提案
锚定保留的 MASTER_SCOPE_ID 哨兵（全零 UUID，永不注册）；Pi 命令面与 CC
gate-preview 镜像同锚。workspace/daily action 仍 fail-closed。

### F3（已修）stale 禁止根条目毒化 export 禁写根 — commit 6b9a2e1

`exportMemory`（及 CC gate-preview 镜像）曾把每条注册条目都当作 export
deny-root，stale 家目录条目导致 home 下任何位置的导出被拒。修复：deny-root
构建以 `forbiddenWorkspaceRootReason`（doctor 同一谓词，经 registry.env 探测）
跳过禁止根条目；真实工作区根与中央存储根仍拒绝。02 §6.2 已补"凡以 Registry
条目为输入的消费方必须以该谓词跳过"的通则。

### F4（已修）FR-03 首跑引导措辞抢先 — commit c1d7498

`composer.ts` onboardingBody（~L94）改为非抢先："若用户本回合已提出任何
任务或问题，先直接执行……仅当本回合没有其他请求时，才在回复末尾用一两句话
顺带提及……绝不作为开场白，绝不重复追问，至多提及一次"。测试断言匹配
非抢先措辞且 doesNotMatch 旧的"本回合请先/招呼用户"。禁止根落地后 home 等
根不再是工作区，其引导自然消失；引导仅针对真实新工作区。

### F5（本轮收尾修复）composer.ts 陈旧 doc-comment

`ComposeInput.onboarding` 的注释（L56-58）仍描述旧抢先行为
（"指导 Agent 主动招呼用户"），与 L94 实际非抢先文案矛盾。已改为与实现
一致的非抢先描述。纯注释改动，无行为变化。

### 保留处置（不改）

- `/tmp` 不纳入禁止根集合：测试夹具依赖 tmp 沙箱（02 §6.2 记录了取舍，
  沙箱以注入 fake homedir 规避误伤）。
- exact 命中允许 inode 变化（路径消失后重建仍按 canonical path 命中）：
  canonical path 是身份锚点，属既有设计，非本轮问题。

## 运维提示（生产 stale 条目）

生产 Registry（`~/.pi/agent/workspace-memory`）中既有的 stale
`/Users/aezi`（agentName "aezi"，rev 0）工作区注册**现已被解析全面跳过
（inert）**：不作 exact 命中、不作祖先、不进 fs-identity/rebind 候选、
不再作为 export deny-root、lastSeenAt 不再触达。本次修复**未改动生产
store**——用户可选择日后用清理工具（doctor 会持续提示该条目）手动移除，
也可无限期保留，无任何行为影响。

## 文档

01-需求文档.md 与 02-架构方案.md 均升至 v1.9：§7 工作区判定规则新增
禁止根规则（规则 2/3/4），FR-02 排除禁止根首次初始化，FR-03 改非抢先；
02 §6.2 记录解析步骤 2 早退、条目跳过、git-root 回退与消费方通则。

## 验证

最终全量套件（check + unit + integration + concurrency + security +
migration + e2e + cc）输出与退出码见 `evidence/homedir-final.txt`；
前一轮 gate 见 `evidence/homedir-gate.txt`。所有测试运行于 mkdtemp 沙箱
（PATH_MEMORY_ROOT/HOME 注入 fake、PI_CODING_AGENT_DIR 清洗），生产
`~/.pi/agent/workspace-memory` 全程未触碰。
