# zed.pi-thread-session-restore-fix

Native Pi session ID sync and restart recovery for Zed Terminal Threads.

## Problem

In Zed multi-root workspaces, `pi-acp` receives only the first project directory as its working directory and hides custom Pi TUI views. Many users run the `pi` CLI inside Zed's Threads panel as Terminal Threads instead.

When you close Zed, three problems occur:

1. Zed sends `SIGHUP` and terminates every running `pi` process.
2. Zed reopens restored Terminal Threads as plain shells, and shell `PS1` escapes overwrite the `π - ...` sidebar titles.
3. Unnamed Pi sessions show only the folder name, and Pi hides session IDs from the terminal title and default footer.

Finding and reopening the right Pi sessions after a Zed restart takes manual guesswork.

## Solution

This package keeps Pi native in Zed Terminal Threads without `tmux` or `screen`.

1. **Visible session IDs and titles (`extensions/zed-terminal-sync.ts`)**
   - Sets the terminal title (`OSC 0`) to `π - <name> · <13-char-id> - <repo>`, or `π - <13-char-id> · <repo>` when unnamed.
   - Shows the full session UUID and session name in a one-line widget below the editor.
   - Adds `/session-id` to print and copy the exact `pi --session '<file>'` command.
2. **Crash and close tracking (`extensions/zed-terminal-sync.ts`)**
   - Tracks active Zed Pi processes (`ZED_TERM` set) in `~/.pi/agent/tmp/zed-sessions/live/`.
   - Marks clean exits (`/quit` or `Ctrl+D`) as `closed`.
   - Marks Zed closes (`SIGHUP`, `SIGTERM`, stream loss, or dead process IDs) as `interrupted`.
3. **Automatic recovery picker (`bin/zed-pi-thread.sh` and `lib/zed-pi-picker.mjs`)**
   - Runs from Zed's `agent.terminal_init_command` when a Terminal Thread opens or restarts.
   - Lists unattached `interrupted` sessions with session name, 13-char ID, repository, age, and last prompt preview.
   - Claims each resumed session atomically so two restored tabs cannot open the same session file.
   - Starts a new `pi` session directly when no interrupted sessions wait.
4. **Sidebar title protection (`bin/zed-pi-setup.sh`)**
   - Guards Bash `PS1` title escapes (`\e]0;...`) and Oh-My-Zsh auto-titles when Zed sets `ZED_TERM`.
   - Preserves saved `π - ...` titles in Zed's sidebar across restarts.

## Requirements

- Pi coding agent (`pi`) installed on `PATH` (or at `~/.pi/agent/bin/pi`)
- Node.js 22 or newer
- Zed editor on Linux or macOS

## Installation

Install the Pi package from GitHub:

```bash
pi install git:github.com/instrumentl/zed.pi-thread-session-restore-fix
```

Then configure Zed and your shell with either option below.

### Option A: Configure from inside Pi

Start `pi`, then run:

```text
/zed-setup
```

Pi shows the proposed changes for Zed `settings.json` and your shell file (`~/.bashrc` or `~/.zshrc`), then asks for confirmation before writing them.

### Option B: Configure from your terminal

Preview the changes first:

```bash
~/.pi/agent/git/github.com/instrumentl/zed.pi-thread-session-restore-fix/bin/zed-pi-setup.sh --dry-run
```

Apply the changes and verify the setup:

```bash
~/.pi/agent/git/github.com/instrumentl/zed.pi-thread-session-restore-fix/bin/zed-pi-setup.sh --apply
~/.pi/agent/git/github.com/instrumentl/zed.pi-thread-session-restore-fix/bin/zed-pi-setup.sh --check
```

Restart Zed after setup finishes.

## Usage

- **Name a session**: Run `/name <title>` in Pi. Zed updates the sidebar title automatically.
- **Copy the resume command**: Run `/session-id` in Pi.
- **Restore after restarting Zed**: Click any restored Terminal Thread in the sidebar. When interrupted sessions exist, press `Enter` (or `1`–`9`) in the picker to resume one.
- **Picker shortcuts**:
  - `Enter` or `1`–`9`: resume the selected session
  - `n`: start a new Pi session
  - `r`: browse recent sessions in the current repository
  - `a`: browse recent sessions across all repositories
  - `/`: filter by session name, ID, repository, or prompt
  - `x`: dismiss the selected interrupted session
  - `X`: clear all interrupted sessions
  - `s` or `q`: drop to a plain shell
- **Open the picker manually**: Run `zed-pi-thread.sh --pick` (or `--all`) from any terminal.

## Uninstall

Remove the Zed and shell entries first:

```bash
~/.pi/agent/git/github.com/instrumentl/zed.pi-thread-session-restore-fix/bin/zed-pi-setup.sh --uninstall
```

Or run `/zed-setup uninstall` inside Pi, then remove the package:

```bash
pi remove git:github.com/instrumentl/zed.pi-thread-session-restore-fix
```

## Development

Run the test suite:

```bash
npm test
```

## License

MIT
