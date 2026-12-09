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

## Network

Network access goes through nono's proxy. Known sites pass, a deny list is blocked, and everything else follows a default. Two optional JSON files hold the policy, all fields optional:

- `~/.config/corral/network.json`: yours to edit (a read-only Nix symlink works). `$XDG_CONFIG_HOME` is honoured.
- `~/.local/state/corral/network.json`: overrides written by `corral net`. `$XDG_STATE_HOME` is honoured. Decisions are appended to `network-log.jsonl` next to it.

```json
{
  "preset": "developer",
  "allow": ["*.mycompany.dev"],
  "deny": ["pastebin.com"],
  "unknown": "allow",
  "localhost": true
}
```

- `preset`: a nono network profile (`minimal`, `developer`, `claude-code`, `codex`, `opencode`, `enterprise`) or `none`.
- `allow` / `deny`: hostname patterns only: `example.com`, `*.example.com` (subdomains), `jenkins.*.ci.example.com` (a whole-label `*` matches one label), `*`, IPv4 and IPv6 addresses. No URLs, paths or ports. Deny wins. The lists of both files are merged; `preset`, `unknown` and `localhost` from the overrides win.
- `unknown`: `allow` (and log), `deny` or `ask` for hosts on neither list. The default is `allow`.
- `localhost`: lets the sandbox connect to and listen on localhost ports (default `true`; without it the agent cannot reach its own dev server). Off also denies loopback addresses through the proxy. macOS Seatbelt cannot restrict binding by address, so with `true` sandboxed processes can listen on all interfaces, and a dev server the agent starts may be reachable from the LAN.

The policy is re-read for every command, and the plugin's approval server re-reads it for every host nono hasn't decided: a host on the current deny list is refused, one on the current allow list is granted, and the rest follow `unknown`. A running command keeps the policy it started with for hosts on its static lists and for hosts it was already granted; changes apply to new commands and to new unknown hosts. An invalid, unreadable or oversized (over 64 KiB) file makes shell commands refuse to run. The shell wrapper takes the policy locations and the approval socket from the plugin, not from the session's environment, and `NONO_*` variables are dropped. The file helper never has network access.

```fish
bin/corral net show
bin/corral net allow api.linear.app
bin/corral net deny pastebin.com
bin/corral net forget pastebin.com
bin/corral net unknown deny
bin/corral net localhost off
bin/corral net preset minimal
bin/corral net log 20
```

## Desktop

OpenCode Desktop (2.5.0 or newer) gets a settings page and an approval dialog from the plugin's `./gui-experimental` bundle. Build it once, and again after pulling:

```fish
bun install && bun run build
```

Without `dist/gui-experimental.cjs` the server part still loads and the UI is simply absent. Restart the app after building.

- **Settings › Corral:** preset, what to do with unknown hosts, localhost, the allowed and denied hosts (entries from `~/.config/corral/network.json` are marked "from config" and read-only, the rest can be removed) and the last 50 decisions, each with Allow and Deny buttons. Changes go to the overrides file, the same one `corral net` writes.
- **Approval dialog:** with `unknown: "ask"`, a sandboxed command that reaches an unknown host opens a dialog in every window, plus a system notification when the app is in the background. Deny, Allow once, Allow for this command, Always allow and Always deny are the choices. The "always" choices write to the overrides file. No answer within 60 seconds, or dismissing the dialog, denies. A host that is not a single hostname or IP (such as `*`) is denied without asking, and an approval that arrives after a newer deny rule or after localhost was turned off is refused.
- The plugin's RPC needs the server password, which the sandboxed agent does not have, so it cannot answer its own prompts or change the policy.

The GUI plugin API is experimental and may change between OpenCode releases.

## Known limitations

- Only `shell`, `read`, `edit`, `write` and `patch` are covered. `glob`, `grep`, `webfetch`, MCP servers, LSP and formatters still run unsandboxed in the server.
- Nono's default profile also allows writes to the shared temp dir (`$TMPDIR`) and user caches, outside the project.
- A multi-file `patch` is not atomic: if the sandbox refuses a later file, the earlier ones stay changed.
- The Desktop terminal pane (PTYs) does not go through `shell.create.before` and is not sandboxed.
- OpenCode can run the first shell command at a location before its plugins finish loading (a cold-start race in OpenCode v2's plugin lifecycle). That command then runs with the normal, unsandboxed shell, so the fail-closed behaviour only applies once the plugin is active. See the e2e test.
- Setting `corral-shell` as the shell changes OpenCode's shell detection after the hook (for example shell-specific syntax handling). This is untested in Desktop and needs investigation.
- Network policy only covers the shell. Tools that ignore `HTTP_PROXY`/`HTTPS_PROXY` cannot connect at all, macOS DNS lookups still go out, and `unknown: "ask"` denies unless the Desktop dialog is answered in time (the terminal UI and `opencode serve` without a Desktop window never answer). `webfetch` and MCP servers are not covered, and there is no credential proxy.
- Signed commits through 1Password's `op-ssh-sign` fail inside the sandbox.
- macOS only.

## Development

```sh
bun run build   # the Desktop bundle, dist/gui-experimental.cjs
bun run typecheck
bun test        # needs nono and opencode; the e2e test starts a real `opencode serve`
```
