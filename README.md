# corral

Prototype OpenCode v2 server plugin that runs the agent's shell commands and its built-in `read`, `edit`, `write` and `patch` tools inside a [nono](https://nono.sh) kernel sandbox. The sandbox is scoped to the project directory of each OpenCode location (`ctx.location.directory`). The model never supplies the root.

## Requirements

- macOS (the per-root read-only rules are Seatbelt rules)
- [`nono`](https://nono.sh) on `PATH` (or `/opt/homebrew/bin/nono`, or `CORRAL_NONO_BIN`)
- OpenCode v2, or `bun`, to run the TypeScript sources

## Try it

Load the checkout as a local plugin in a scratch project's `opencode.json`:

```json
{ "plugins": ["/path/to/corral"] }
```

Pass options with the object form:

```json
{ "plugins": [{ "package": "/path/to/corral", "options": { "allowedRoots": ["/Users/me/work"] } }] }
```

## What it does

- **Shell:** a `create.before` hook swaps OpenCode's shell for `bin/corral-shell`. It validates the root, scrubs secret-looking environment variables and runs the real shell under `nono run`.
- **`read`, `edit`, `write` and `patch`:** only `execute` is replaced. Names, descriptions and schemas stay OpenCode's. Permission prompts (with the diff for `edit`, `write` and `patch`) still go through `ctx.permission.assert`. Writes plan first and commit only if every file is unchanged since the plan. The file work happens in a long-running helper that itself runs inside `nono`, so the kernel enforces every syscall.
- **Root validation:** the root must be a directory strictly inside `~/Projects`, `~/.local/share/opencode/worktree`, the system temp dir, or an `allowedRoots` entry (also `CORRAL_ALLOWED_ROOTS`, colon-separated). `/`, `$HOME` and its parents are always refused.
- **Read-only inside the root:** `.git/hooks`, `.git/config`, `.git/config.worktree`, `.git` itself (no rename, even before `git init`), `.opencode`, `opencode.json*` and `.envrc`, plus the real targets of any of these that are symlinks. Corral's own checkout is read-only too, and so is the runtime profile directory (`~/.local/state/corral/profiles`). For git worktrees the main repository's `hooks`, `config` and `config.worktree` are protected too, after verifying the worktree pointers.
- **Launcher:** `bin/corral` starts Bun from the package directory with `--no-env-file`, so a workspace `bunfig.toml` (with `preload`) or `.env` is never loaded outside the sandbox. The shell keeps the requested working directory if it is inside the root and refuses one outside it.
- **Fail closed once active:** hooks are always installed. An invalid root, a missing `nono` or a crashed helper makes the call fail with a readable error. Nothing falls back to an unsandboxed path after the plugin has loaded.

## Known limitations

- Only `shell`, `read`, `edit`, `write` and `patch` are covered. `glob`, `grep`, `webfetch`, MCP servers, LSP and formatters still run unsandboxed in the server.
- Nono's default profile also allows writes to the shared temp dir (`$TMPDIR`) and user caches, outside the project.
- A multi-file `patch` is not atomic: if the sandbox refuses a later file, the earlier ones stay changed.
- The Desktop terminal pane (PTYs) does not go through `shell.create.before` and is not sandboxed.
- OpenCode can run the first shell command at a location before its plugins finish loading (a cold-start race in OpenCode v2's plugin lifecycle). That command then runs with the normal, unsandboxed shell, so the fail-closed behaviour only applies once the plugin is active. See the e2e test.
- Setting `corral-shell` as the shell changes OpenCode's shell detection after the hook (for example shell-specific syntax handling). This is untested in Desktop and needs investigation.
- No network policy or credential proxy yet. Nono's default network access applies.
- Signed commits through 1Password's `op-ssh-sign` fail inside the sandbox.
- macOS only.

## Development

```sh
bun run typecheck
bun test        # needs nono and opencode; the e2e test starts a real `opencode serve`
```
