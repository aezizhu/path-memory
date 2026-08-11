#!/usr/bin/env bash
# Run each test file in its own tsx process to avoid node:test runner hang.
# 沿用 vendor/pi-hermes-memory/tests/run-all.sh 的运行方式；
# 增加第一个参数指定测试目录（默认 tests/）。
set -euo pipefail
PASS=0

TEST_DIR="${1:-tests}"
TEST_TIMEOUT="${TEST_TIMEOUT:-120}"
if [[ ! "$TEST_TIMEOUT" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "Invalid TEST_TIMEOUT: $TEST_TIMEOUT (expected a non-negative number of seconds)" >&2
  exit 2
fi

TIMEOUT_BIN=()
if [[ ! "$TEST_TIMEOUT" =~ ^0+([.]0+)?$ ]]; then
  if command -v timeout >/dev/null 2>&1; then
    TIMEOUT_BIN=(timeout)
  elif command -v gtimeout >/dev/null 2>&1; then
    TIMEOUT_BIN=(gtimeout)
  fi
fi

run_test_file() {
  local file="$1"
  if ((${#TIMEOUT_BIN[@]} > 0)); then
    "${TIMEOUT_BIN[@]}" --kill-after=5s "$TEST_TIMEOUT" npx tsx --test "$file"
  else
    npx tsx --test "$file"
  fi
}

FAIL=0
for f in $(find "$TEST_DIR" -name '*.test.ts' | sort); do
  echo "--- $f ---"
  if run_test_file "$f"; then
    PASS=$((PASS + 1))
  else
    rc=$?
    if [[ "$rc" -eq 124 && ${#TIMEOUT_BIN[@]} -gt 0 ]]; then
      echo "TIMEOUT (>${TEST_TIMEOUT}s): $f"
    else
      echo "FAILED (exit $rc): $f"
    fi
    FAIL=$((FAIL + 1))
  fi
done

if ((FAIL > 0)); then
  echo "$FAIL test file(s) failed, $PASS passed ($TEST_DIR)"
  exit 1
fi
echo "All $PASS test files passed ($TEST_DIR)"
