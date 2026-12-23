#!/bin/sh
# Check that a compiled ring binary works: scripts/smoke.sh <binary> <expected version>
# Uses its own temporary database and a stand-in agent, so it needs nothing but curl.
set -eu

bin="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
want="$2"
tmp="$(mktemp -d)"
server=""
cleanup() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

export RING_DB="$tmp/ring.db" RING_SPECIALISTS="$tmp/specialists"
unset RING_SPECIALIST RING_WAIT_TIMEOUT RING_ANSWER_TIMEOUT RING_IDLE_TIMEOUT

fail() {
  echo "smoke test failed: $1" >&2
  exit 1
}
contains() { # <text> <expected part> <what was checked>
  case "$1" in *"$2"*) ;; *) echo "$1" >&2; fail "$3" ;; esac
}
handle() { # <party letter>: read a secret handle from stdin
  grep -oE "[0-9]+$1-[a-z0-9]{6}" | head -n 1
}

got="$("$bin" --version)"
[ "$got" = "$want" ] || fail "expected version $want, got $got"

# Capture each command's output on its own line: inside a pipeline or another command's
# arguments, set -e wouldn't notice that it failed.

# Two agents talk.
dial="$("$bin" dial --as caller --json "smoke question")"
a="$(echo "$dial" | handle A)"
[ -n "$a" ] || fail "dial gave no handle"
answer="$("$bin" answer "${a%%A-*}" --as callee --json)"
contains "$answer" "smoke question" "answer didn't show the message"
b="$(echo "$answer" | handle B)"
"$bin" say "$b" --timeout 0 "smoke reply" >/dev/null
reply="$("$bin" wait "$a" --timeout 5)"
contains "$reply" "smoke reply" "wait didn't deliver the reply"
"$bin" hangup "$a" >/dev/null

# A specialist: the binary starts itself as a supervisor and puts itself on the agent's PATH.
mkdir "$RING_SPECIALISTS"
cat >"$tmp/agent.sh" <<'AGENT'
ring say "$RING_HANDLE" --timeout 0 "specialist reply"
ring hangup "$RING_HANDLE"
AGENT
cat >"$RING_SPECIALISTS/echo.md" <<SPECIALIST
---
description: Replies once.
command: [sh, "$tmp/agent.sh"]
cwd: "$tmp"
---
Reply once.
SPECIALIST
reply="$("$bin" dial --to echo --as caller --timeout 20 "hello")"
contains "$reply" "specialist reply" "the specialist didn't reply"

# The dashboard page is embedded in the binary.
"$bin" dashboard --port 0 >"$tmp/dashboard.log" 2>&1 &
server=$!
url=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  url="$(grep -oE 'http://[0-9a-z.:]+' "$tmp/dashboard.log" | head -n 1 || true)"
  [ -z "$url" ] || break
  sleep 1
done
[ -n "$url" ] || { cat "$tmp/dashboard.log" >&2; fail "the dashboard didn't start"; }
page="$(curl -fsS --max-time 10 "$url/")"
contains "$page" 'name="ring-token"' "the dashboard page didn't load"

echo "ok: $(basename "$bin") $got"
