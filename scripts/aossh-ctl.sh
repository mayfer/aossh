#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)

PID_FILE="${AOSSH_PID_FILE:-/tmp/aossh.pid}"
LOG_FILE="${AOSSH_LOG_FILE:-/tmp/aossh.log}"
HOST="${AOSSH_HOST:-mutv.local}"
PORT="${AOSSH_PORT:-4177}"
PROVIDER="${AOSSH_PROVIDER:-openrouter}"
MODEL="${AOSSH_MODEL:-google/gemini-4-neon}"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  pid=$(cat "$PID_FILE" 2>/dev/null || true)
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

print_urls() {
  if [ -f "$LOG_FILE" ]; then
    grep -E '(GUI URL:|Tailscale:|Target:|Agents:)' "$LOG_FILE" | tail -n 8 || true
  fi
}

do_start() {
  if is_running; then
    echo "aossh is already running (PID $(cat "$PID_FILE"))."
    print_urls
    return 0
  fi

  cd "$REPO_DIR"

  key_file="${AOSSH_API_KEY_FILE:-}"
  if [ -z "$key_file" ] && [ -r "$HOME/.config/aossh/openrouter.key" ]; then
    key_file="$HOME/.config/aossh/openrouter.key"
  fi

  : > "$LOG_FILE"

  set -- bun run src/cli.ts serve \
    --host "$HOST" \
    --tailscale \
    --agents \
    --provider "$PROVIDER" \
    --model "$MODEL" \
    --port "$PORT"

  if [ -n "$key_file" ] && [ -r "$key_file" ]; then
    set -- "$@" --api-key-file "$key_file"
  fi

  if command -v setsid >/dev/null 2>&1; then
    setsid "$@" </dev/null >>"$LOG_FILE" 2>&1 &
  else
    nohup "$@" </dev/null >>"$LOG_FILE" 2>&1 &
  fi
  pid=$!
  echo "$pid" > "$PID_FILE"

  i=0
  while [ "$i" -lt 30 ]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "aossh exited during startup. Log ($LOG_FILE):"
      cat "$LOG_FILE"
      rm -f "$PID_FILE"
      return 1
    fi
    if grep -q "aossh bridge ready!" "$LOG_FILE" 2>/dev/null; then
      echo "aossh started (PID $pid, log: $LOG_FILE)"
      print_urls
      return 0
    fi
    i=$((i + 1))
    sleep 0.2 2>/dev/null || sleep 1
  done

  echo "aossh started (PID $pid) — still initializing; check $LOG_FILE:"
  tail -n 20 "$LOG_FILE" || true
}

do_stop() {
  if is_running; then
    pid=$(cat "$PID_FILE")
    kill "$pid" 2>/dev/null || true
    i=0
    while [ "$i" -lt 15 ] && kill -0 "$pid" 2>/dev/null; do
      i=$((i + 1))
      sleep 0.2 2>/dev/null || sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
    echo "aossh stopped (was PID $pid)."
  else
    rm -f "$PID_FILE"
    echo "aossh is not running."
  fi
}

do_status() {
  if is_running; then
    echo "aossh is running (PID $(cat "$PID_FILE"), log: $LOG_FILE)"
    print_urls
  else
    echo "aossh is not running."
    return 1
  fi
}

case "${1:-}" in
  start) do_start ;;
  stop) do_stop ;;
  restart) do_stop; do_start ;;
  status) do_status ;;
  *)
    echo "Usage: $0 {start|stop|restart|status}" >&2
    exit 1
    ;;
esac
