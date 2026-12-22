# corral

OpenCode v2 plugin that runs the agent's shell commands and its built-in `read`, `edit`, `write`, `patch`, `glob`, `grep`, and `webfetch` tools inside a [nono](https://nono.sh) kernel sandbox, scoped to the current project directory.

## Requirements

- macOS (the per-root read-only rules use macOS Seatbelt)
- [`nono`](https://nono.sh) on `PATH` (or at `/opt/homebrew/bin/nono`, or configured via `nonoBin` / `CORRAL_NONO_BIN`)
- OpenCode v2 (2.6.0 or newer for the Desktop UI)
- `bun` (to run the plugin and tests)

## Install

Clone the repository and install dependencies:

```sh
git clone <repo-url> /path/to/corral
cd /path/to/corral
bun install
```

## Enable in OpenCode

You can enable corral globally (recommended) or per project. OpenCode Desktop loads the GUI plugin from both your global `~/.config/opencode/opencode.json(c)` and active local project `opencode.json(c)` files.

### Global

Add corral to `~/.config/opencode/opencode.json(c)`:

```jsonc
// ~/.config/opencode/opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/corral"]
}
```

Alternatively, symlink the checkout into `~/.config/opencode/plugins/corral`.

Quit and reopen OpenCode Desktop if it does not pick up the new plugin automatically. You should then see:

- **Settings → Extensions → Plugins → corral** (toggle its Desktop UI on or off)
- **Settings → Corral** (configure policy and view recent decisions)

> **Note:** Loading corral globally sandboxes **every** project you open in OpenCode.
> - By default, corral only sandboxes projects inside `~/Projects`, `~/.local/share/opencode/worktree`, or `$TMPDIR`. Projects located elsewhere will refuse to run shell/file tools until you add a parent directory to `allowedRoots` (see below).
> - To disable corral for a single project, add `"-corral"` to that project's `opencode.json`:
>   ```json
>   { "plugins": ["-corral"] }
>   ```

### Per project

To try corral on a single project without enabling it globally, add it to that project's `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/corral"]
}
```

The shell and file sandboxing, the TUI approval dialog, and `bin/corral policy` work immediately for that project, and OpenCode Desktop picks up the GUI plugin while that local project is active.

## Plugin options

Use the object form in `opencode.json(c)` to configure corral:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/corral",
      "options": {
        "allowedRoots": ["/Users/me/work"],
        "nonoBin": "/opt/homebrew/bin/nono"
      }
    }
  ]
}
```

| Option | Env var fallback | Description |
| --- | --- | --- |
| `allowedRoots` | `CORRAL_ALLOWED_ROOTS` (colon-separated) | Extra parent directories corral is allowed to sandbox projects under (in addition to `~/Projects`, `~/.local/share/opencode/worktree`, and `$TMPDIR`). A project must be strictly inside an allowed directory (not the directory itself); `/`, `$HOME`, and parents of `$HOME` are always refused. |
| `nonoBin` | `CORRAL_NONO_BIN` | Explicit path to the `nono` binary if it is not on `PATH` or at `/opt/homebrew/bin/nono`. |

## Network policy

Sandboxed shell commands route network access through nono's proxy. Known hosts from a preset pass, denied hosts are blocked, and everything else follows `unknown`.

Policy is loaded from optional JSON files (all fields optional):

- `~/.config/corral/policy.json` — static config you manage yourself (read-only symlinks such as Nix/Home Manager work). Honours `$XDG_CONFIG_HOME`.
- `~/.local/state/corral/policy.json` — global mutable overrides edited by `corral policy` and OpenCode Desktop. Honours `$XDG_STATE_HOME`. Decisions are logged to `access-log.jsonl` next to it.
- `~/.local/state/corral/projects/<hash>.json` — per-project overrides edited by `corral policy --project` and OpenCode Desktop. Lists are merged on top of global/config; scalar fields (`preset`, `unknown`, `localhost`) override global values when set.

```json
{
  "preset": "developer",
  "allow": ["*.mycompany.dev"],
  "deny": ["pastebin.com"],
  "unknown": "allow",
  "localhost": true,
  "mcp": { "github": "host", "untrusted": "deny" },
  "execute": "ask",
  "websearch": "allow"
}
```

### Fields

- **`preset`** (default `"developer"`): a nono network profile (`minimal`, `developer`, `claude-code`, `codex`, `opencode`, `enterprise`) or `"none"`.
- **`allow` / `deny`**: hostname patterns (`example.com`, `*.example.com`, `jenkins.*.ci.example.com`, `*`, IPv4, IPv6). No URLs, paths, or ports. Deny always wins over allow. Lists from both files are merged; scalar fields (`preset`, `unknown`, `localhost`) from the overrides file win.
- **`unknown`** (default `"allow"`): what happens when a host matches neither list:
  - `"allow"` — allow and log
  - `"ask"` — prompt via the OpenCode Desktop or TUI approval dialog (denies after 60 seconds or if no UI answers)
  - `"deny"` — block
- **`localhost`** (default `true`): allow sandboxed processes to connect to and listen on localhost ports (needed for local dev servers). Turning it off also blocks loopback addresses through the proxy. Note that macOS Seatbelt cannot restrict binding by interface, so with `true` a dev server started by the agent may be reachable on the LAN.
- **`mcp`** (default `{}`): maps an MCP server name from your OpenCode config to `"sandbox"`, `"host"` or `"deny"`. Servers not listed run `"sandbox"`ed. Per-server entries merge across config, global and project files, the most specific one winning.
- **`credentials`** (default `{}`): configures API services injected by nono's reverse proxy so sandboxed shells and MCP servers only see a phantom token while the real secret stays on the host (macOS Keychain under service `"corral"`, `op://` 1Password references, host `command` capture such as `gh auth token`, or host `env`). Never store secret values in `policy.json`. Modes per service: `"off"`, `"read"` (GET/HEAD/OPTIONS only), `"ask-write"` (reads allowed, writes prompt in Desktop/TUI), or `"full"`.
- **`execute`** (default `"ask"`): OpenCode's Code Mode `execute` tool. `"allow"`, `"ask"` or `"deny"`.
- **`websearch`** (default `"allow"`): OpenCode's built-in `websearch` tool. `"allow"`, `"ask"` or `"deny"`.

### Managing from Desktop

In **Settings → Corral**, the page is split into five tabs so it stays uncluttered:

- **Network:** switch scope between **This project** and **Global**, configure `preset`, `unknown` ("Other hosts"), `localhost`, and allowed/denied host patterns (`from config`, `global`, `project`).
- **Directories:** add extra read-only or read-write directories per project or globally (with a native folder picker in Desktop). Changes apply immediately on the next tool call and restart the file helper automatically.
- **Tools & MCP:** set **Code Mode (execute)** and **Web Search (websearch)** to Allow, Ask or Deny; set each MCP server (the ones found in OpenCode's config, or any name you type) to **Sandbox**, **Host** or **Deny**; and mediate CLI tools (`aws`, `glab`, `gh`, `kubectl`, `terraform`, or any custom executable on `PATH`) in their own nono sub-sandbox with **Allow**, **Ask**, or **Deny** (globally or per project). Credentials (e.g. `~/.aws`, `~/.config/glab-cli`, macOS keychain) stay inaccessible to the agent shell and are only granted inside the mediated tool's sub-sandbox. Each sub-sandbox can also read the system and Nix/mise/Homebrew binaries (so `glab` can run `git` and `/usr/bin/security` for keychain lookups) and your global git config, including `includeIf` files that apply to the project. The built-in presets also refuse invocations that print the credentials they hold, even when allowed: `gh auth token` and `--show-token` (`gh`, `glab`), `glab config get token`, `aws configure export-credentials` and `aws configure get`, and `kubectl config view`. This is a guard against accidents and obvious exfiltration, not a boundary: an allowed tool can still use its credentials through other commands.
- **Credentials:** configure proxy-injected API tokens (presets for **GitHub**, **GitLab**, or any custom HTTPS API) with modes **Off**, **Read-only**, **Ask on write**, or **Full access**. Tokens are stored write-only in your macOS Keychain (or captured on the host via e.g. `gh auth token`) and never written to policy files or exposed to the sandbox.
- **Access Log:** filterable history of recent network, CLI tool, built-in tool, and proxied API write decisions with one-click **Allow** / **Deny** buttons.

When **Other hosts**, a mediated **CLI tool**, **execute** or **websearch** is set to **Ask**, reaching an unknown host or invoking that tool opens an approval dialog in OpenCode Desktop and the OpenCode TUI (and sends a system notification if the app or terminal is in the background) with choices: **Deny**, **Allow once**, **Allow for this command** / **Allow for this session**, **Allow for this project**, **Always allow**, **Deny for this project**, and **Always deny**.

All UI edits write to `~/.local/state/corral/policy.json` (global) or `~/.local/state/corral/projects/<hash>.json` (per project), the same files `corral policy` uses. The plugin's RPC requires the OpenCode server password, which sandboxed processes do not have, so the agent cannot answer its own prompts or modify policy.

### Managing from the CLI

```sh
bin/corral policy show
bin/corral policy allow api.linear.app
bin/corral policy deny pastebin.com
bin/corral policy forget pastebin.com
bin/corral policy unknown ask          # allow | ask | deny | reset
bin/corral policy localhost off        # on | off | reset
bin/corral policy preset minimal       # none | minimal | developer | claude-code | codex | opencode | enterprise | reset
bin/corral policy dir read ~/work/shared
bin/corral policy dir write ~/work/scratch
bin/corral policy dir forget ~/work/shared
bin/corral policy tool aws ask         # allow | ask | deny | reset
bin/corral policy tool glab allow
bin/corral policy execute ask          # allow | ask | deny | reset
bin/corral policy websearch deny       # allow | ask | deny | reset
bin/corral policy mcp github host      # sandbox | host | deny | reset
bin/corral policy credential github read         # off | read | ask-write | full | reset
bin/corral policy credential github allow "POST:/repos/myorg/*/issues"
bin/corral policy log 20

# Store/remove/list API tokens in macOS Keychain (never written to policy.json):
bin/corral credential set gitlab
bin/corral credential list
bin/corral credential remove gitlab

# Per-project overrides (defaults to current directory if no path is given):
bin/corral policy --project allow api.linear.app
bin/corral policy --project /path/to/repo localhost off
bin/corral policy --project dir read ~/work/shared
bin/corral policy --project tool aws ask
bin/corral policy --project mcp github deny
bin/corral policy --project execute allow
bin/corral policy --project localhost reset

# Clean stale per-project $TMPDIR entries (older than 7 days; --all removes everything):
bin/corral tmp clean
bin/corral tmp clean --project --all
```

(`bin/corral net` remains an alias for `bin/corral policy`.)

Changes take effect on the next command and for any new unknown hosts on running commands (already-decided static hosts and previously granted hosts stay as they were when the command started). An unreadable, invalid, or oversized (> 64 KiB) policy file causes shell commands to fail closed.

## How the sandbox works

- **Shell:** a `create.before` hook replaces OpenCode's shell with `bin/corral-shell`, which validates the project root, scrubs secret-looking environment variables (`*_KEY`, `*_SECRET`, `*_TOKEN`, `*_PASSWORD`, `OPENAI_*`, `ANTHROPIC_*`, `DATABASE_URL`, `SSH_AUTH_SOCK`, `NONO_*`, etc.), and runs the real shell inside `nono run`.
- **`read`, `edit`, `write`, `patch`, `glob`, `grep`:** only `execute` is replaced; tool names, schemas, and OpenCode's diff/permission prompts stay intact. File operations run in a long-running helper process inside `nono` (with no network access), so the kernel enforces every syscall. Writes plan first and commit only if files are unchanged since planning.
- **`webfetch`:** runs inside `nono` with the same network policy and approval server as sandboxed shell commands, so `allow`/`deny`, `unknown`, `localhost`, and logging all apply to `webfetch` too.
- **Protected paths inside the project:** `.git` (cannot be renamed away), `.git/hooks`, `.git/config`, `.git/config.worktree`, `.opencode`, `opencode.json*`, and `.envrc` (plus symlink targets of any of these) are read-only inside the sandbox. Corral's own checkout, `~/.config/corral`, and `~/.local/state/corral` are read-only too. For git worktrees, the main repository's `hooks`, `config`, and `config.worktree` are protected after verifying worktree pointers.
- **Launcher:** `bin/corral` starts Bun from corral's package directory with `--no-env-file`, so an untrusted workspace's `bunfig.toml` or `.env` is never loaded outside the sandbox.
- **1Password SSH commit signing:** when your global git config sets `gpg.ssh.program` to `op-ssh-sign` and the 1Password SSH agent socket is present, corral adds a nono `command_policies` shim for `op-ssh-sign` restricted to git signing/verification (`-Y sign|verify|check-novalidate -n git` and `-Y find-principals`) and points `git` at the shim via `GIT_CONFIG_*`. Only `op-ssh-sign` can reach the 1Password agent socket; all other processes in the sandbox remain denied.
- **MCP servers:** a `ctx.mcp.transform` hook rewrites every local server's command to `corral mcp-wrap -- <command>`, which re-reads the policy on each start and then runs the server inside `nono` in the project (`sandbox`), directly on the host (`host`), or refuses to start (`deny`). A denied server is also marked `disabled` in OpenCode. Only variables set in that server's own `environment` keep a secret-looking name; everything else secret-looking from the host is dropped, as for shell commands. Remote servers cannot be sandboxed, so they are disabled when `deny` is set or when their host is on the deny list (or is loopback while `localhost` is off). Changing MCP, deny-list or localhost policy from Desktop reloads MCP servers; after `corral policy` edits, reload OpenCode.
- **`execute` and `websearch`:** an `execute.before` tool hook applies the `execute` and `websearch` modes to every call. **Ask** opens the approval dialog with a one-line preview of the code or query (up to 200 characters); **Allow for this command** lasts for the rest of that OpenCode session. A denial fails the call with a tool error. Every decision is logged.
- **Fail closed once active:** hooks are always installed. An invalid root, missing `nono`, invalid network policy, or crashed helper fails the tool call with an error instead of falling back to unsandboxed execution.

## Known limitations

- Only `shell`, `read`, `edit`, `write`, `patch`, `glob`, `grep`, `webfetch` and local MCP servers are sandboxed. LSP, formatters, and the Desktop terminal pane (PTYs) still run unsandboxed.
- `execute` (Code Mode) and `websearch` are gated, not sandboxed: once allowed they run in OpenCode's own process, and `websearch` sends its query to the search provider. Code Mode programs can call other tools, so leave `execute` on `ask` or `deny` unless you trust the session.
- Sandboxed MCP servers see the project, the network policy and nono's runtime defaults only. A server that needs other host files or credentials must be set to `host` (or the directory added under Directories). Remote MCP servers are only filtered by host, not sandboxed, and MCP servers outside the project's `opencode.json` (managed or well-known config) go through the same transform.
- Sandboxed processes get a private per-project `$TMPDIR` under `~/.local/state/corral/tmp/`, and `/tmp`, `/private/var/tmp` and `/var/folders` are neither readable nor writable (a project that lives there keeps access to itself). Programs that ignore `$TMPDIR` and ask macOS for the temp directory directly fail; bare `mktemp` is one, so use `mktemp -p "$TMPDIR"`. Entries older than 7 days are pruned when the plugin starts, or on demand with `bin/corral tmp clean`.
- Multi-file `patch` rolls back earlier changes in the same patch if a later file fails, but is not crash-atomic (a process kill mid-commit can still leave earlier files modified).
- OpenCode v2 has a cold-start race where the first shell command at a location can run before plugins finish loading, bypassing the sandbox until the plugin is active.
- Replacing the shell with `corral-shell` affects OpenCode's shell detection after the hook; shell-specific syntax handling in Desktop is untested.
- Network policy applies to sandboxed shell commands, `webfetch` and sandboxed MCP servers. Tools that ignore `HTTP_PROXY`/`HTTPS_PROXY` cannot connect, macOS DNS lookups still go out, and `unknown: "ask"` denies unless an OpenCode Desktop window or TUI session answers in time (headless `opencode serve` sessions without a connected UI never answer).
- macOS only.
- The OpenCode GUI plugin API (`./gui-experimental`) is experimental and may change between releases.

## Development

```sh
bun run typecheck  # TypeScript check (server, tests, and GUI)
bun test           # requires nono and opencode; e2e tests start a real `opencode serve`
```
