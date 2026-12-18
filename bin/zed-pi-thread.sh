#!/usr/bin/env bash
# zed-pi-thread.sh — launch or resume Pi inside a Zed Threads panel terminal
#
# When unattached interrupted Pi sessions exist, opens an interactive picker
# showing session names, short IDs, and prompt previews. Otherwise starts a
# fresh Pi session directly (or --pick/--all to browse sessions anytime).
#
# Usage:
#   zed-pi-thread.sh [--pick] [--all] [--json] [--help] [-- <pi args...>]
set -euo pipefail

resolve_script_dir() {
  local src="${BASH_SOURCE[0]}"
  while [[ -L "$src" ]]; do
    local dir
    dir=$(cd -P -- "$(dirname -- "$src")" && pwd)
    src=$(readlink -- "$src")
    [[ "$src" != /* ]] && src="$dir/$src"
  done
  cd -P -- "$(dirname -- "$src")" && pwd
}

SCRIPT_DIR=$(resolve_script_dir)
PKG_ROOT=$(cd -P -- "$SCRIPT_DIR/.." && pwd)
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
PICKER="$PKG_ROOT/lib/zed-pi-picker.mjs"
PI_BIN=$(command -v pi || true)

if [[ -z "$PI_BIN" && -x "$AGENT_DIR/bin/pi" ]]; then
  PI_BIN="$AGENT_DIR/bin/pi"
fi

usage() {
  cat <<'USAGE'
zed-pi-thread.sh — launch or resume Pi in a Zed Terminal Thread.

  zed-pi-thread.sh           auto-resume interrupted sessions or start new Pi
  zed-pi-thread.sh --pick    always open the interactive session picker
  zed-pi-thread.sh --all     open the picker showing sessions across all repos
  zed-pi-thread.sh --json    print discovered interrupted and recent sessions
  zed-pi-thread.sh --help    this text
USAGE
}

PICKER_ARGS=()
PI_ARGS=()
PASS_PI=0

while (($#)); do
  if ((PASS_PI)); then
    PI_ARGS+=("$1")
    shift
    continue
  fi
  case "$1" in
    --pick|--all|--json)
      PICKER_ARGS+=("$1")
      shift
      ;;
    --cwd|--state-dir|--sessions-dir)
      PICKER_ARGS+=("$1" "${2:?missing value for $1}")
      shift 2
      ;;
    --)
      PASS_PI=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      PI_ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ "${PICKER_ARGS[*]:-}" == *"--json"* ]]; then
  exec node "$PICKER" "${PICKER_ARGS[@]}"
fi

if [[ "${PI_ZED_NO_AUTO:-}" == "1" ]] || [[ ! -t 0 ]] || [[ ! -t 1 ]]; then
  exit 0
fi

if [[ -z "$PI_BIN" ]]; then
  printf 'zed-pi-thread: could not find pi executable in PATH\n' >&2
  exit 1
fi

DECISION=$(node "$PICKER" "${PICKER_ARGS[@]}")
ACTION="${DECISION%%$'\t'*}"

case "$ACTION" in
  RUN)
    SESSION_FILE="${DECISION#*$'\t'}"
    exec_or_run=("$PI_BIN" --session "$SESSION_FILE")
    if ((${#PI_ARGS[@]})); then
      exec_or_run+=("${PI_ARGS[@]}")
    fi
    "${exec_or_run[@]}"
    # Reset sidebar title after Pi exits cleanly.
    printf '\033]0;%s@%s: %s\007' "${USER:-user}" "${HOSTNAME:-host}" "$PWD"
    ;;
  NEW)
    exec_or_run=("$PI_BIN")
    if ((${#PI_ARGS[@]})); then
      exec_or_run+=("${PI_ARGS[@]}")
    fi
    "${exec_or_run[@]}"
    printf '\033]0;%s@%s: %s\007' "${USER:-user}" "${HOSTNAME:-host}" "$PWD"
    ;;
  SHELL)
    # Restore standard terminal title when user drops to bash.
    printf '\033]0;%s@%s: %s\007' "${USER:-user}" "${HOSTNAME:-host}" "$PWD"
    ;;
esac
