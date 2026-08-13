# Full Audit R2 — path-memory (Pi + Claude Code dual-host memory system)

- Auditor role: fresh independent auditor (no reuse of prior-round conclusions; conclusions drawn from source text + command exit codes only).
- Baseline commit under audit: `11c41dc` (local HEAD == origin/main at audit start), plus the working-tree changes staged for this round (§9.1 lock fences + `~/.claude` boundary symmetry).
- Date: 2026-08-13, Asia/Singapore. Host: local Mac (audit + fix, no remote target touched).
- Scope reviewed in depth: locking/concurrency (`atomic-lock-coordinator`, `lock-wait`, `master-store`, `workspace-store`, `identity-projection`, `registry-store`), resolver isolation (`resolver`, `resolver-rebind`, forbidden-root), handoff data boundary (`data-boundary`, `report-back`, `broker`, `cc-agent-executor`, `handoff-child`, `handoff-guard`), CC gate (`pre-tool-use`, `session-start`, `gate-token`), shared storage root (`adapters/shared/storage-root`). ~19k LOC scanned; the above read line-by-line.

## Issue counts by severity

| Severity | Found | Fixed | Open |
|---|---|---|---|
| Critical | 0 | 0 | 0 |
| High | 1 | 1 | 0 |
| Medium | 0 | 0 | 0 |
| Low / informational | 3 | 0 (no action) | 0 |

## High-1 — Handoff child can exfiltrate `~/.claude.json` via `$HOME/.claude.json` in bash (FIXED)

- File: `src/collaboration/data-boundary.ts`, `decideChildBash` (raw-substring defense line).
- Category: isolation / credential leak (incomplete fix within this round).
- This round added `~/.claude` and `~/.claude.json` to `agentDirs` and added raw substrings `"/.pi/"` and `"/.claude/"` to the bash scanner to close the shell-`$HOME`-expansion class (the guard cannot see `$HOME`, which the child's shell expands at exec time). `~/.claude.json` is a **flat file** with no trailing slash, so the `/.claude/` substring does not cover it. The `.credentials.json` OAuth token (under `.claude/`) is covered, but `~/.claude.json` — which holds CC cross-workspace project config and `mcpServers` env blocks that routinely carry API keys/tokens — was left reachable.

### Failure scenario (empirically reproduced pre-fix)

A handoff child granted `Bash` runs `cat $HOME/.claude.json` (or `${HOME}/.claude.json`). Child env inherits `HOME` (`cc-agent-executor` spawns with `{...process.env, ...spec.env}`), so the shell expands it to the real home and reads the real file; its contents flow back through the model transcript and `report-back` to the parent. Pre-fix probe result:

```
DENY  ok        <= cat $HOME/.claude/.credentials.json
ALLOW ***LEAK*** <= cat $HOME/.claude.json
ALLOW ***LEAK*** <= cat ${HOME}/.claude.json
DENY  ok        <= cat ~/.claude.json          (~ is token-normalized, so caught)
```

The gap is cross-host: both `adapters/pi/handoff-child.ts` and `adapters/claude-code/hooks/pre-tool-use.ts` route bash through the same `decideChildBash`. The staged test `tests/unit/handoff-boundary.test.ts` "bash：引用 ~/.claude … 均拒绝" tested `$HOME/.claude/.credentials.json` (dir form, caught) but never the flat-file `$HOME/.claude.json` form — a test blind spot that masked the gap.

### Fix

Added `"/.claude.json"` to the `rawRoots` substring list in `decideChildBash`. This substring is contained in every dangerous form: `$HOME/.claude.json`, `${HOME}/.claude.json`, `~/.claude.json`, and the absolute path. Post-fix probe:

```
DENY  ok  <= cat $HOME/.claude/.credentials.json
DENY  ok  <= cat $HOME/.claude.json
DENY  ok  <= cat ${HOME}/.claude.json
DENY  ok  <= cat ~/.claude.json
ALLOW ok  <= ls -la && npm test
ALLOW ok  <= cat ./src/index.ts
ALLOW ok  <= grep -r claude src/        (contains "claude" but not "/.claude.json" — not over-blocked)
ALLOW ok  <= node build.js
```

Regression test extended in `tests/unit/handoff-boundary.test.ts` to assert `$HOME/.claude.json` and `${HOME}/.claude.json` are denied and the absolute flat-file form is denied.

## Low / informational (reviewed, no action)

- **L-1 identity-projection §9.1 fence revision-recheck is near-dead in the normal path.** In `writeWorkspaceIdentity`, `current` and `fenced` are read back-to-back with no awaiting/suspension between them, so `fenced.revision !== current.revision` can essentially only fire under an OS suspend between two synchronous `readFileSync` calls. The meaningful protection is the `isCurrentOwner(lease.token)` check (now wired from `registry-store`). Harmless defense-in-depth; keep.
- **L-2 master-store fence runs after backup creation.** An aborted fence (`§9.1` lease-takeover) leaves an orphan backup on disk. Wasted I/O only, no correctness impact; keep.
- **L-3 `resolveAndRegister` calls `ensureWorkspaceMeta` before `saveLocked`'s CAS.** Because the whole body runs under the held registry lock, `saveLocked`'s fresh-read CAS cannot fail there, so no orphan `workspace.json` is produced in practice (and doctor projection-repair would reclaim one if it were). Keep.

## Independently verified sound (spot-checks passed)

- Forbidden-root isolation (`resolver.forbiddenWorkspaceRootReason` + all five resolution steps skip forbidden-root entries; home/filesystem-root cwd early-returns `no-workspace` with zero writes/touch). Sound.
- §9.1 lock fences in `master-store.write` / `workspace-store.write` align with `registry-store.saveLocked` fresh-read CAS; no false aborts in single-holder operation (start-read and fence-read are separated only by in-lock computation). Sound.
- CC gate-token single-use consume (rename-then-read atomic claim; authoritative re-read after claim; `pin` layer+revision TOCTOU close). Sound.
- Handoff binding checks (session-start + pre-tool-use double enforcement, fail-closed on mismatch with exit 2 / stderr marker). Sound.
- `decideChildRead` / `decideChildWrite` / `checkReferences` normalize `~`/`@`/relative/case variants via `canonicalStoragePathSync` (native realpath) before boundary tests; `~/.claude.json` is caught on those paths. Sound.
- Shared storage-root resolution is env-driven (`PATH_MEMORY_ROOT` → `PI_CODING_AGENT_DIR` → existing Pi store → neutral default) with no real-home probing in branches 1/2. Sound.

## Verification

Full suite, exact order, all exit 0 (see `evidence/full-audit-r2-final.txt`):

| Suite | Result |
|---|---|
| `npm run check` (tsc --noEmit) | EXIT 0 |
| `npm test` (unit) | 32 files, EXIT 0 |
| `npm run test:integration` | 5 files, EXIT 0 |
| `npm run test:concurrency` | 2 files, EXIT 0 |
| `npm run test:security` | 5 files, EXIT 0 |
| `npm run test:migration` | 4 files, EXIT 0 |
| `npm run test:e2e` | 3 files, EXIT 0 |
| `npm run test:cc` (build + cc) | 13 files, EXIT 0 |
| **Total** | **64 files / 607 test cases, 0 failures** |

Production store guard: `find ~/.pi/agent/workspace-memory -newermt '3 hours ago'` → 0 files, before and after the run (tests self-sandbox to tmpdir).

## Overall assessment

The system is **sound**. Isolation, locking/CAS, handoff boundary, and CC gate designs are internally consistent and fail-closed. One real High-severity credential-exfiltration gap (an incomplete fix in this round's own boundary work) was found, reproduced, fixed, and regression-tested; all other spot-checks passed. Rating: **A- / ship** after this fix lands.
