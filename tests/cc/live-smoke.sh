#!/usr/bin/env bash
# CC live smoke（CC-5 Exit Gate，opt-in）：WSM_CC_LIVE=1 才执行，其余情况
# 打印跳过原因后 exit 0（套件不因环境缺失而假红）。
#
# 形态（计划 §CC-5）：临时 CLAUDE_CONFIG_DIR＋临时项目＋临时
# PATH_MEMORY_ROOT（沙箱铁律：绝不触真实 ~/.claude、~/.pi、真实记忆），
# --settings 接线本插件 SessionStart hook、--mcp-config 接线本插件 MCP
# server，然后 `claude -p` 让模型调 workspace_memory status。
#
# 通过判据（全部客观、来自退出码与落盘产物）：
#   1. claude -p 退出码 0；
#   2. 输出含 workspaceId（模型真实调到了工具）；
#   3. 沙箱 PATH_MEMORY_ROOT 下 registry/workspaces.json 已建立
#      （MCP server 确实落在沙箱中央存储，而非任何真实路径）；
#   4. runtime/cc-sessions/ 有会话文件（SessionStart hook 真实跑过）。
# 证据：evidence/cc-live-smoke.txt。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_ROOT="$(cd "$HERE/../.." && pwd)"
EVIDENCE_DIR="$SOURCE_ROOT/evidence"
EVIDENCE="$EVIDENCE_DIR/cc-live-smoke.txt"
mkdir -p "$EVIDENCE_DIR"

log() { printf '%s\n' "$*" | tee -a "$EVIDENCE"; }

: >"$EVIDENCE"
log "# CC live smoke — $(TZ=Asia/Singapore date '+%Y-%m-%d %H:%M:%S %z') (Asia/Singapore)"

if [[ "${WSM_CC_LIVE:-}" != "1" ]]; then
  log "SKIPPED: WSM_CC_LIVE!=1 (live smoke is opt-in; run WSM_CC_LIVE=1 tests/cc/live-smoke.sh)"
  exit 0
fi

if ! command -v claude >/dev/null 2>&1; then
  log "SKIPPED: no 'claude' binary on PATH — cannot run a live claude -p session"
  exit 0
fi
CLAUDE_BIN="$(command -v claude)"
CLAUDE_VERSION="$("$CLAUDE_BIN" --version 2>/dev/null || echo unknown)"
log "claude binary: $CLAUDE_BIN ($CLAUDE_VERSION)"

DIST_MCP="$SOURCE_ROOT/dist/src/adapters/claude-code/mcp-server.js"
DIST_SESSION_START="$SOURCE_ROOT/dist/src/adapters/claude-code/hooks/session-start.js"
if [[ ! -f "$DIST_MCP" || ! -f "$DIST_SESSION_START" ]]; then
  log "dist missing — building once (npm run build)"
  if ! (cd "$SOURCE_ROOT" && npm run build >>"$EVIDENCE" 2>&1); then
    log "FAILED: npm run build failed — cannot smoke without dist artifacts"
    exit 1
  fi
fi

# ── 沙箱（全部临时；退出即弃，绝不指向真实配置或记忆路径） ──────────
TMP_BASE="$(mktemp -d "${TMPDIR:-/tmp}/wsm-cc-live-XXXXXX")"
CONFIG_DIR="$TMP_BASE/claude-config"
PROJECT_DIR="$TMP_BASE/project"
MEMORY_ROOT="$TMP_BASE/memory-root"
mkdir -p "$CONFIG_DIR" "$PROJECT_DIR" "$MEMORY_ROOT"
chmod 700 "$TMP_BASE" "$CONFIG_DIR"
log "sandbox: CLAUDE_CONFIG_DIR=$CONFIG_DIR"
log "sandbox: project=$PROJECT_DIR"
log "sandbox: PATH_MEMORY_ROOT=$MEMORY_ROOT"

# ── 认证预检：临时 CLAUDE_CONFIG_DIR 天然无凭据（实测 2.1.228：keychain
# 条目不随自定义 config dir 生效）。按序尝试，全不可用则如实 SKIP：
# 1. ANTHROPIC_API_KEY 环境直传；
# 2. macOS keychain（Claude Code-credentials）→ 0600 临时副本，结束即删；
# 3. 已有 ~/.claude/.credentials.json → 0600 临时副本（只读源文件）。
if [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then
  log "auth: ANTHROPIC_API_KEY passthrough"
elif CRED="$(security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null)" \
    && [[ -n "$CRED" ]]; then
  printf '%s' "$CRED" >"$CONFIG_DIR/.credentials.json"
  chmod 600 "$CONFIG_DIR/.credentials.json"
  unset CRED
  log "auth: seeded temp .credentials.json from macOS keychain (wiped on exit)"
elif [[ -f "$HOME/.claude/.credentials.json" ]]; then
  cp "$HOME/.claude/.credentials.json" "$CONFIG_DIR/.credentials.json"
  chmod 600 "$CONFIG_DIR/.credentials.json"
  log "auth: seeded temp .credentials.json from existing credentials file (read-only source)"
else
  log "SKIPPED: no usable credentials (no ANTHROPIC_API_KEY, no keychain entry, no credentials file) — a fresh CLAUDE_CONFIG_DIR cannot authenticate"
  rm -rf "$TMP_BASE"
  exit 0
fi

SETTINGS="$TMP_BASE/settings.json"
cat >"$SETTINGS" <<EOF
{
  "permissions": {
    "allow": ["mcp__workspace-memory__workspace_memory"]
  },
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "node \"$DIST_SESSION_START\"" }
        ]
      }
    ]
  }
}
EOF

MCP_CONFIG="$TMP_BASE/mcp-config.json"
cat >"$MCP_CONFIG" <<EOF
{
  "mcpServers": {
    "workspace-memory": {
      "command": "node",
      "args": ["$DIST_MCP"],
      "env": { "PATH_MEMORY_ROOT": "$MEMORY_ROOT" }
    }
  }
}
EOF

PROMPT='Call the workspace_memory tool with action "status", then reply with exactly the JSON envelope the tool returned (no commentary).'

TIMEOUT_CMD=()
if command -v timeout >/dev/null 2>&1; then TIMEOUT_CMD=(timeout 300)
elif command -v gtimeout >/dev/null 2>&1; then TIMEOUT_CMD=(gtimeout 300); fi

OUT_FILE="$TMP_BASE/claude-out.json"
log ""
log "## claude -p run"
set +e
(
  cd "$PROJECT_DIR" &&
  CLAUDE_CONFIG_DIR="$CONFIG_DIR" PATH_MEMORY_ROOT="$MEMORY_ROOT" \
  ${TIMEOUT_CMD[@]+"${TIMEOUT_CMD[@]}"} "$CLAUDE_BIN" -p "$PROMPT" \
    --settings "$SETTINGS" \
    --mcp-config "$MCP_CONFIG" \
    --strict-mcp-config \
    --allowedTools "mcp__workspace-memory__workspace_memory" \
    --output-format json \
    --max-turns 6
) >"$OUT_FILE" 2>"$TMP_BASE/claude-err.txt"
CLAUDE_EXIT=$?
set -e
log "claude exit code: $CLAUDE_EXIT"
log "--- stdout (first 4000 bytes) ---"
head -c 4000 "$OUT_FILE" | tee -a "$EVIDENCE" >/dev/null
log ""
log "--- stderr (first 2000 bytes) ---"
head -c 2000 "$TMP_BASE/claude-err.txt" | tee -a "$EVIDENCE" >/dev/null
log ""

FAIL=0
if [[ $CLAUDE_EXIT -ne 0 ]]; then
  log "FAIL[1]: claude -p exited non-zero ($CLAUDE_EXIT)"
  FAIL=1
else
  log "PASS[1]: claude -p exited 0"
fi

if grep -q "workspaceId" "$OUT_FILE"; then
  log "PASS[2]: output contains workspaceId (tool really invoked)"
else
  log "FAIL[2]: output lacks workspaceId — tool likely never invoked"
  FAIL=1
fi

if [[ -f "$MEMORY_ROOT/registry/workspaces.json" ]]; then
  log "PASS[3]: sandbox central store created ($MEMORY_ROOT/registry/workspaces.json)"
else
  log "FAIL[3]: sandbox central store missing — MCP server did not run against PATH_MEMORY_ROOT"
  FAIL=1
fi

if [[ -d "$MEMORY_ROOT/runtime/cc-sessions" ]] && \
   [[ -n "$(ls -A "$MEMORY_ROOT/runtime/cc-sessions" 2>/dev/null)" ]]; then
  log "PASS[4]: SessionStart hook ran (runtime/cc-sessions populated)"
else
  log "FAIL[4]: no cc-sessions state — SessionStart hook did not run"
  FAIL=1
fi

if [[ $FAIL -ne 0 ]]; then
  # 失败保留沙箱供排查，但凭据副本一律先行销毁。
  rm -f "$CONFIG_DIR/.credentials.json"
  log "RESULT: FAILED (see failures above; sandbox retained at $TMP_BASE for inspection, credentials wiped)"
  exit 1
fi

log "RESULT: PASSED — live claude -p reached workspace_memory status inside the sandbox store"
rm -rf "$TMP_BASE"
exit 0
