#!/usr/bin/env bash
# zed-pi-setup.sh — configure Zed terminal_init_command and shell title guards
#
# Idempotently wires Zed Terminal Threads to zed-pi-thread.sh and keeps bash
# or zsh from overwriting Pi's session title in Zed's sidebar on restart.
#
# Usage:
#   zed-pi-setup.sh [--check | --dry-run | --apply | --uninstall]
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
MODE="apply"

while (($#)); do
  case "$1" in
    --check) MODE="check"; shift ;;
    --dry-run) MODE="dry-run"; shift ;;
    --apply) MODE="apply"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    -h|--help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *)
      printf 'unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

INIT_CMD="$PKG_ROOT/bin/zed-pi-thread.sh"
CORE_MOD="$PKG_ROOT/lib/zed-pi-setup-core.mjs"

node --input-type=module - "$MODE" "$INIT_CMD" "$CORE_MOD" <<'NODE'
import { pathToFileURL } from "node:url";

const [mode, initCmd, corePath] = process.argv.slice(2);
const { runSetup } = await import(pathToFileURL(corePath).href);
const res = runSetup({ mode, initCmd });
for (const line of res.messages) {
  console.log(line);
}
process.exit(res.exitCode);
NODE

if [[ "$MODE" == "apply" ]]; then
  chmod +x "$PKG_ROOT/bin/zed-pi-thread.sh" "$PKG_ROOT/bin/zed-pi-setup.sh" "$PKG_ROOT/lib/zed-pi-picker.mjs"
fi
