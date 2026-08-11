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
| `src/store/atomic-lock-coordinator.ts` | `src/storage/locks/atomic-lock-coordinator.ts` | 逐字节复制；仅 import 路径适配（`./sqlite-native.js` → `../sqlite/sqlite-native.js`）。Registry/handoff lock key 扩展留 Phase 3/7 | Phase 2 |
| `src/store/markdown-mutation-lock.ts` | `src/storage/markdown/markdown-mutation-lock.ts` | 逐字节复制；仅 import 路径适配（→ `../locks/…`、`../canonical-storage-path.js`） | Phase 2 |
| `src/store/content-scanner.ts` | `src/storage/markdown/content-scanner.ts` | 上游 scanContent/scanSecrets 原样保留；Phase 5 追加 `scanContentDetailed` 结构化扫描（secret/injection-heuristic/invisible-unicode 分类、overridable 标记）与 `ScannerConfig` 可配置规则（extraSecretRules/extraThreatRules/disabledThreatIds，secret 无禁用面）；false-positive 与 override 审计测试见 tests/security/scanner-security.test.ts | Phase 2/5 |
| `src/store/fts-query.ts` | `src/storage/sqlite/fts-query.ts` | 逐字节复制，零改动 | Phase 2 |
| `src/store/db.ts` | `src/storage/sqlite/db.ts` | 逐字节复制；仅 import 路径适配（→ `../locks/…`、`../canonical-storage-path.js`） | Phase 2 |
| `src/store/schema.ts` | `src/storage/sqlite/schema.ts` | 支撑依赖（db.ts 需要）：逐字节复制，零改动 | Phase 2 |
| `src/store/sqlite-native.ts` | `src/storage/sqlite/sqlite-native.ts` | 支撑依赖（db.ts/lock coordinator 需要）：逐字节复制，零改动 | Phase 2 |
| `src/store/canonical-storage-path.ts` | `src/storage/canonical-storage-path.ts` | 支撑依赖（mutation lock/db.ts 需要）：逐字节复制，零改动 | Phase 2 |
| `src/project.ts` | — | （待改造：basename 身份 → UUID Registry/canonical path） | Phase 3 |
| `src/index.ts` | — | （待拆分：host-neutral core 与 PiHostAdapter；Phase 2 已建 `src/core/{domain,ports}` 六 ports，PiHostAdapter 留 Phase 6） | Phase 2/6 |

### 配套测试映射（Phase 2）

| Upstream 测试（vendor/pi-hermes-memory/tests/store/） | 本仓路径（tests/unit/storage/…） | 本地改动 |
| --- | --- | --- |
| `atomic-lock-coordinator.test.ts` | `locks/atomic-lock-coordinator.test.ts` | 仅 import/moduleUrl 路径适配 |
| `markdown-mutation-lock.test.ts` | `markdown/markdown-mutation-lock.test.ts` | 仅 import 路径适配 |
| `content-scanner.test.ts` | `markdown/content-scanner.test.ts` | 仅 import 路径适配 |
| `db.test.ts` | `sqlite/db.test.ts` | import 路径适配；3 处 `db.pragma(...)` → `db.pragma!(...)`（上游 tsc 仅覆盖 src/，本仓 tsconfig 连测试一起 strict 检查，`pragma` 为可选成员） |
| （无独立上游测试） | `sqlite/fts-query.test.ts` | 本仓新增：上游对 fts-query.ts 的覆盖内嵌于未移植的 sqlite-memory-store/session-search 测试，此文件为移植后补齐的直接覆盖（含真实 FTS5 表验证） |

S2 验证证据：`evidence/S2-check.txt`（tsc exit=0）、`evidence/S2-npm-test.txt`（9 个测试文件、150 pass/0 fail，exit=0）。
