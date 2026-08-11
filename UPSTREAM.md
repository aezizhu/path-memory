# Upstream Baseline

## 来源

| 项 | 值 |
| --- | --- |
| Repo | https://github.com/chandra447/pi-hermes-memory |
| Release tag | v0.9.4 |
| Commit SHA | `26f0acaa7741a81ea28eb992ab7ffcfdb7b50a0c` |
| 许可证 | MIT（Copyright (c) 2025 Chandra Teja，见 `THIRD_PARTY_NOTICES.md`） |
| Vendored 路径 | `vendor/pi-hermes-memory/`（未做任何修改） |

## CI 状态（固定 commit）

GitHub Actions check-runs @ `26f0aca`（查询于 2026-08-11，GitHub API）：

| Check | 结论 |
| --- | --- |
| Type Check | success |
| Lint | success |
| Min Supported SDK | success |
| Tests | success |

## 本地基线验证（2026-08-11，macOS，node v22.23.2 / npm 10.9.8）

命令以固定 commit 的 package scripts 为准，结论以退出码为准，
完整输出见 `evidence/S1-upstream-baseline.txt`，依赖清单见 `evidence/S1-upstream-deps.json`：

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `npm install` | 0 | better-sqlite3 native 模块编译并可加载（node22 ABI 验证通过） |
| `npm run check` | 0 | `tsc --noEmit` 无错误 |
| `npm test` | 0 | 46 个测试文件全部通过（node:test 汇总：tests=803 pass=803 fail=0） |

注：上游 README 宣称 732 tests；实测该 commit 为 46 个 `*.test.ts` 文件、803 个
node:test 断言级用例（含 subtests），以实测为准。

## Vendored 文件映射表（upstream-diff ledger 骨架）

后续每次从 upstream 改造复用文件时在此登记一行；`本仓路径` 为空表示尚未移植。

| Upstream 路径（vendor/pi-hermes-memory/） | 本仓路径（src/…） | 改造摘要 | 引入阶段 |
| --- | --- | --- | --- |
| `src/store/atomic-lock-coordinator.ts` | — | （待移植：lease/WAL/fencing，增加 Registry/handoff lock key） | Phase 2+ |
| `src/store/markdown-mutation-lock.ts` | — | （待移植：跨进程 Markdown mutation lock） | Phase 2+ |
| `src/store/content-scanner.ts` | — | （待移植：injection/secret scanning，可配置规则） | Phase 5 |
| `src/project.ts` | — | （待改造：basename 身份 → UUID Registry/canonical path） | Phase 3 |
| `src/index.ts` | — | （待拆分：host-neutral core 与 PiHostAdapter） | Phase 2/6 |
