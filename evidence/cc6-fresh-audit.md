# CC-6 fresh adversarial audit — Claude Code adapter

Four independent auditors (confirmation-chain forgery, handoff boundary,
cross-host consistency, spec conformance), each finding triple-verified by
adversarial voters. Two High findings survived verification and are fixed
below; the rest were refuted or are recorded as accepted low-severity items.

## Fixed — High

### H-1 Handoff child tool guard had no default-deny (exfiltration channel)

`decideCcChildToolCall` returned `null` for the `other` category and the hook
short-circuited on it, so every tool outside Read/Grep/Glob/Write/Edit/
MultiEdit/NotebookEdit/Bash — WebFetch, WebSearch, Task, any project-supplied
`mcp__*` — ran unguarded and unaudited inside a handoff child. Layer-1
containment relied on `--allowedTools` being a hard sandbox, but Claude Code
unions it with the user's `permissions.allow`, and WebFetch is commonly
allowlisted. A read-only handoff could legitimately Read `master/USER.md`
and then POST it anywhere.

Fix: the guard now derives the set of tools the handoff actually granted
(`effectiveAllowlist`, lifted into `handoff-protocol.ts` as the single source
shared with the broker, mapped through `cc-tool-names`) and denies — with a
`handoff-path-denied` audit line — any tool outside it. An unreadable
envelope denies everything. This also closes the narrower hole where a
read-only handoff could Write inside the target workspace because the host's
global allow-list permitted the Write tool.

Regression tests: ungranted exfil tools (WebFetch/WebSearch/Task/`mcp__*`)
denied and audited; read-only handoff cannot Write in-bounds; unreadable
envelope fails closed. (`tests/cc/pre-tool-use-child-guard.test.ts`)

### H-2 Approved gate diff was not pinned (TOCTOU, silent overwrite)

The gate token carried no revision, and `baseRevision` is schema-optional and
defaulted at execution time to the *current* revision. Sequence: PreToolUse
previews a diff at revision N and the user approves; a concurrent Pi or CC
session writes N+1; the MCP call then defaults its CAS base to N+1, so the
compare-and-swap passes trivially and an `overwrite`/`forget`/`restore`
silently destroys content the approver never saw — in exactly the shared-store
concurrency scenario the project advertises.

Fix: `gate-preview` now reports the layer and revision the diff was computed
against; `issueGateToken` pins it into the token; `CcConfirmation` compares
the pin against the execution-time revision and denies with
`gate-stale-revision` on drift (and `gate-stale-unverifiable` when the
revision cannot be read). Actions that do not mutate a memory layer
(export/rebind/accept) pin `null` and skip the check.

Regression tests: stable revision approves; drift denies; a different layer
moving does not false-positive; unverifiable denies; `pin: null` skips.
(`tests/cc/cc-confirmation-matrix.test.ts`)

## Accepted (Medium/Low, documented)

- `lastUserPrompt` is keyed by cwd hash, so two concurrent Claude Code
  sessions in the same directory can read each other's last prompt. Worst
  case downgrades a direct write to a proposal — the safe direction.
- `isProjectTrusted()` returns true inside a Claude Code-invoked process:
  Claude Code exposes no trust API to hooks and only runs project hooks after
  its own folder-trust prompt. Best available substitute; recorded in the
  plan's non-1:1 list.
- Mid-execution nested confirmations (`scanner-override`,
  `approve-reference-escape`) always deny on the Claude Code tool surface —
  identical to the Pi tool surface; only Pi's command surface offers them.
