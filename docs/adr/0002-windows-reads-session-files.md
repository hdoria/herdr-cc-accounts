# Windows tells the account from Claude's session files

**Status:** accepted

ADR-0001 tells which account a process uses by reading its `CLAUDE_CONFIG_DIR` with `ps -E`, which only macOS has. Windows does not let one process read the environment of another without native code, and it has no `ps`, `pgrep` or Keychain. The rest of ADR-0001 holds there unchanged: one folder per account, the login is the folder's `.credentials.json` (Claude Code on Windows keeps it there, with no Keychain), and the user's configuration is linked, never copied.

Claude Code writes `sessions/<pid>.json` into the folder it runs in, and before that, from its first moment, a `sessions/<pid>.<hash>.key`. On Windows the folder whose `sessions/` names a process is that process's account:

- **Which account.** A process belongs to the account whose `sessions/` holds `<pid>.json` with that `pid`, or a `<pid>.*.key` file. The key file is never opened, as `.credentials.json` is never opened: only its name is read. A pid found in more than one account is `unknown`. A process with no such file takes the account of its nearest ancestor that has one, up to 8 levels, the way an MCP server or a hook inherits `CLAUDE_CONFIG_DIR` on macOS.
- **Which processes.** One `Get-CimInstance Win32_Process` query, through `powershell.exe` and with a timeout, lists every process with its parent, executable and command line. Each command answers from that list, read once, instead of `ps` and `pgrep`. Processes of other users show no command line there and are left out, as `pgrep -u` leaves them out on macOS. The Claude desktop app is `claude.exe` too, so it is left out by its install folder.
- **Links.** Folders are linked as junctions, which need no privilege. Files (`settings.json`, `CLAUDE.md`, `keybindings.json`, `history.jsonl`) need a symbolic link, which Windows allows only with Developer Mode on; without it `sync` stops and says so.
- **Running the CLI.** Windows cannot start a script by its path, so the mod runs it as `node <mod folder>/cc-accounts`. The fallback on the `PATH` is `cc-accounts.cmd`, beside the script.

## Alternatives we rejected

**Reading the environment of the process.** It takes `NtQueryInformationProcess` and reading another process's memory: native code, a build step and a much larger surface than this tool should have.

**Having the `cc-accounts run` wrapper record which account it started.** It only covers Claude started through the wrapper. A `claude` opened in a pane by hand would never be known, while Claude itself already records its folder in the session file.

**Copying files instead of linking them when Developer Mode is off.** Two copies of `settings.json` drift apart without a word, which ADR-0001 rules out.

## Consequences

- A Claude whose session file is in no account folder (a `CLAUDE_CONFIG_DIR` outside `~/.claude-accounts`) is `unknown`, and `remove` refuses while it runs, as on macOS when an environment cannot be read.
- A Claude that crashed leaves its session file. If Windows gives its pid to a new Claude in another account, that pid is in two folders and reads `unknown` until the old file goes.
- If Claude Code stops writing `sessions/<pid>.json` or renames it, every pane reads `unknown` and `remove` refuses. Nothing is placed in the wrong account.
- A Claude installed with npm (`claude.cmd`) is not started by `cc-accounts run`: Node starts only an `.exe` without a shell. The native installer's `claude.exe` is.
- Listing the processes costs about a second, once per read of the mod (every 30 seconds) and a few times per `remove`.
