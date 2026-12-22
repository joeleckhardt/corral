import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { configDir, POLICY_NAME, stateDir } from "./xdg.ts"

export class CorralError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CorralError"
  }
}

export interface SandboxOptions {
  allowedRoots?: string[]
  nonoBin?: string
}

// Keeps the generated Seatbelt rules trivially safe to quote.
const UNSAFE_PATH = /["\\\x00-\x1f]/

export const packageRoot = path.resolve(import.meta.dirname, "..")

function realpathIfExists(p: string): string | undefined {
  try {
    return fs.realpathSync(p)
  } catch {
    return undefined
  }
}

export function which(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return undefined
}

/** Path shown in permission prompts and results: relative inside the root, absolute outside it. */
export function displayPath(root: string, resolved: string): string {
  const rel = path.relative(root, resolved)
  return rel === "" ? "." : rel.startsWith("..") || path.isAbsolute(rel) ? resolved : rel
}

function allowedBases(options: SandboxOptions): string[] {
  const configured = [...(options.allowedRoots ?? []), ...(process.env.CORRAL_ALLOWED_ROOTS ?? "").split(path.delimiter)]
  return [
    path.join(os.homedir(), "Projects"),
    path.join(os.homedir(), ".local/share/opencode/worktree"),
    os.tmpdir(),
    ...configured,
  ]
    .filter((base) => base !== "")
    .map(realpathIfExists)
    .filter((base): base is string => base !== undefined)
}

/** Returns the realpath of `root` if it is a project directory corral is willing to sandbox. */
export function validateRoot(root: unknown, options: SandboxOptions = {}): string {
  if (typeof root !== "string" || root === "") throw new CorralError("sandbox root is empty")
  if (!path.isAbsolute(root)) throw new CorralError(`sandbox root must be absolute: ${root}`)
  const real = realpathIfExists(root)
  if (!real) throw new CorralError(`sandbox root does not exist: ${root}`)
  if (!fs.statSync(real).isDirectory()) throw new CorralError(`sandbox root is not a directory: ${root}`)
  if (UNSAFE_PATH.test(real)) throw new CorralError(`sandbox root contains unsupported characters: ${real}`)

  const home = realpathIfExists(os.homedir()) ?? os.homedir()
  if (real === path.parse(real).root || real === home || home.startsWith(real + path.sep)) {
    throw new CorralError(`refusing to sandbox ${real}: it is the filesystem root, your home directory or one of its parents`)
  }

  const bases = allowedBases(options)
  if (!bases.some((base) => real.startsWith(base + path.sep))) {
    throw new CorralError(`${real} is not inside an allowed root (${bases.join(", ")})`)
  }
  return real
}

/** Reads a small regular file on the unsandboxed host: no symlinks, FIFOs or devices, never more than `maxBytes`. */
export function readSmallRegularFile(file: string, maxBytes = 4096): string | undefined {
  let fd: number | undefined
  try {
    const before = fs.lstatSync(file)
    if (!before.isFile() || before.size > maxBytes) return undefined
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) return undefined
    const buffer = Buffer.alloc(maxBytes)
    const length = fs.readSync(fd, buffer, 0, maxBytes, 0)
    return buffer.toString("utf8", 0, length).trim()
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/**
 * For a git worktree checkout (`.git` is a file), returns the main repository's git dir.
 * `<root>/.git` can be edited by the sandboxed agent, so the pointers are verified in both directions;
 * otherwise a forged `.git` file could widen the next sandbox. Never spawns git.
 */
export function resolveGitCommonDir(root: string): string | null {
  const dotGit = path.join(root, ".git")
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(dotGit)
  } catch {
    return null
  }
  if (!stat.isFile()) return null

  const pointer = /^gitdir:\s*(.+)$/m.exec(readSmallRegularFile(dotGit) ?? "")?.[1]
  if (!pointer) throw new CorralError(`${dotGit} is not a valid worktree pointer`)
  const gitDir = realpathIfExists(path.resolve(root, pointer))
  const commonRel = gitDir && readSmallRegularFile(path.join(gitDir, "commondir"))
  const commonDir = gitDir && commonRel ? realpathIfExists(path.resolve(gitDir, commonRel)) : undefined
  if (!gitDir || !commonDir) throw new CorralError(`cannot resolve the git common dir for worktree ${root}`)

  const backPointerRaw = readSmallRegularFile(path.join(gitDir, "gitdir"))
  const backPointer = backPointerRaw ? realpathIfExists(path.resolve(gitDir, backPointerRaw)) : undefined
  if (path.dirname(path.dirname(gitDir)) !== commonDir || path.basename(path.dirname(gitDir)) !== "worktrees") {
    throw new CorralError(`${gitDir} is not a worktree directory of ${commonDir}`)
  }
  if (!backPointer || backPointer !== realpathIfExists(dotGit)) {
    throw new CorralError(`${gitDir} does not belong to worktree ${root}`)
  }
  if (UNSAFE_PATH.test(commonDir)) throw new CorralError(`git common dir contains unsupported characters: ${commonDir}`)
  const home = realpathIfExists(os.homedir()) ?? os.homedir()
  if (commonDir === path.parse(commonDir).root || commonDir === home || home.startsWith(commonDir + path.sep)) {
    throw new CorralError(`refusing to allow git common dir ${commonDir}`)
  }
  return commonDir
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]]/g, "\\$&")

function privateDir(dir: string, label: string): string {
  if (UNSAFE_PATH.test(dir)) throw new CorralError(`${label} contains unsupported characters: ${dir}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
    throw new CorralError(`${dir} must be a private directory owned by the current user`)
  }
  return fs.realpathSync(dir)
}

/** Runtime profiles live outside $TMPDIR and the workspace, so a sandboxed child cannot rewrite them. */
function profileDir(): string {
  return privateDir(path.join(os.homedir(), ".local/state/corral/profiles"), "profile directory")
}

/** Path of the per-project `$TMPDIR` without creating it on disk. `root` must already be a realpath. */
function projectTempDirPath(root: string): string {
  return path.join(stateDir(), "tmp", createHash("sha256").update(root).digest("hex").slice(0, 16))
}

const TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The only temp directory a sandboxed process for `root` can use, passed to it as `$TMPDIR`. It lives in corral's
 * state directory, outside the macOS temp directories the sandbox denies, so projects cannot read each other's or the host's temp files.
 * `root` must already be a realpath (see `validateRoot`).
 */
export function projectTempDir(root: string): string {
  privateDir(path.join(stateDir(), "tmp"), "temp directory")
  return privateDir(projectTempDirPath(root), "temp directory")
}

/**
 * Removes temp entries older than `maxAgeMs` inside `~/.local/state/corral/tmp/`.
 * With `root`, only cleans that project's temp directory; otherwise cleans every project's temp directory
 * and removes empty stale project directories too. Never follows symlinks.
 */
export function cleanTempDirs(options: { root?: string; maxAgeMs?: number; now?: number } = {}): { removed: number } {
  const base = path.join(stateDir(), "tmp")
  if (!fs.existsSync(base)) return { removed: 0 }
  const maxAgeMs = options.maxAgeMs ?? TEMP_MAX_AGE_MS
  const cutoff = (options.now ?? Date.now()) - maxAgeMs
  let removed = 0

  const pruneDir = (dir: string): boolean => {
    let entries: string[]
    try {
      entries = fs.readdirSync(dir)
    } catch {
      return false
    }
    let remaining = 0
    for (const name of entries) {
      const target = path.join(dir, name)
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(target)
      } catch {
        continue
      }
      if (stat.isDirectory()) {
        const empty = pruneDir(target)
        if (empty && stat.mtimeMs <= cutoff) {
          try {
            fs.rmdirSync(target)
            removed++
            continue
          } catch {}
        }
        remaining++
      } else if (stat.mtimeMs <= cutoff) {
        try {
          fs.unlinkSync(target)
          removed++
        } catch {
          remaining++
        }
      } else {
        remaining++
      }
    }
    return remaining === 0
  }

  if (options.root) {
    const resolved = realpathIfExists(options.root) ?? path.resolve(options.root)
    const dir = projectTempDirPath(resolved)
    if (fs.existsSync(dir)) pruneDir(dir)
    return { removed }
  }

  let dirs: string[]
  try {
    dirs = fs.readdirSync(base)
  } catch {
    return { removed: 0 }
  }
  for (const name of dirs) {
    const target = path.join(base, name)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(target)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    const empty = pruneDir(target)
    if (empty && stat.mtimeMs <= cutoff) {
      try {
        fs.rmdirSync(target)
        removed++
      } catch {}
    }
  }
  return { removed }
}

// Reads are denied too: `system_read_macos` grants /private (and so every temp directory) read-only.
const HOST_TEMP_DIRS = ["/private/tmp", "/private/var/tmp", "/private/var/folders"]

/**
 * macOS Seatbelt rules that keep config-like files read-only inside the writable root and hide the host's temp directories.
 * `granted` lists the directories the sandbox is given; any that live in a temp directory (a project under `$TMPDIR`) stay accessible.
 */
export function buildSeatbeltRules(
  root: string,
  gitCommonDir?: string | null,
  protectedDir = profileDir(),
  granted: string[] = [root, ...(gitCommonDir ? [gitCommonDir] : [])],
): string[] {
  const q = JSON.stringify
  const packageReal = fs.realpathSync(packageRoot)
  if (UNSAFE_PATH.test(packageReal)) throw new CorralError(`corral install path contains unsupported characters: ${packageReal}`)
  const corralDirs = [configDir(), stateDir()].map((dir) => realpathIfExists(dir) ?? dir)
  for (const dir of corralDirs) {
    if (UNSAFE_PATH.test(dir)) throw new CorralError(`corral directory contains unsupported characters: ${dir}`)
  }
  // The sandbox's own temp directory lives inside the state directory, so the state directory deny must not cover it.
  const tmpDir = projectTempDir(root)
  // A project (or granted directory) that itself lives in a temp directory must stay accessible.
  const exempted = [...granted, tmpDir].filter((p) => HOST_TEMP_DIRS.some((dir) => p === dir || p.startsWith(dir + path.sep)))
  for (const p of exempted) if (UNSAFE_PATH.test(p)) throw new CorralError(`sandbox path contains unsupported characters: ${p}`)
  const hostTemp = `(require-any ${HOST_TEMP_DIRS.map((dir) => `(subpath ${q(dir)})`).join(" ")})`
  const exempt = exempted.length ? ` (require-not (require-any ${exempted.map((p) => `(subpath ${q(p)})`).join(" ")}))` : ""
  const rules = [
    `(deny file-read-data file-write* (require-all ${hostTemp}${exempt}))`,
    `(deny file-write* (subpath ${q(protectedDir)}))`,
    ...corralDirs.map((dir) => `(deny file-write* (require-all (subpath ${q(dir)}) (require-not (subpath ${q(tmpDir)}))))`),
    `(deny file-write* (subpath ${q(packageReal)}))`,
    `(deny file-write* (subpath ${q(path.join(root, ".git/hooks"))}))`,
    `(deny file-write* (literal ${q(path.join(root, ".git/config"))}))`,
    `(deny file-write* (literal ${q(path.join(root, ".git/config.worktree"))}))`,
    `(deny file-write* (subpath ${q(path.join(root, ".opencode"))}))`,
    `(deny file-write* (literal ${q(path.join(root, ".envrc"))}))`,
    `(deny file-write* (regex #"^${escapeRegex(root)}/opencode\\.json[^/]*$"))`,
    // Without this, `.git` could be renamed away and replaced by a directory with its own hooks.
    `(deny file-write* (literal ${q(path.join(root, ".git"))}))`,
  ]

  // A protected path that is a symlink would leave its target writable under the real path.
  const entries = ["opencode.json", ...fs.readdirSync(root).filter((name) => name.startsWith("opencode.json"))]
  const candidates = [".git", ".git/hooks", ".git/config", ".git/config.worktree", ".opencode", ".envrc", ...entries].map((rel) =>
    path.join(root, rel),
  )
  for (const literal of new Set(candidates)) {
    const real = realpathIfExists(literal)
    if (!real || real === literal || UNSAFE_PATH.test(real)) continue
    const kind = fs.statSync(real).isDirectory() ? "subpath" : "literal"
    rules.push(`(deny file-write* (${kind} ${q(real)}))`)
  }

  // A policy file that is a symlink would leave its target writable under the real path.
  for (const file of corralDirs.map((dir) => path.join(dir, POLICY_NAME))) {
    const real = realpathIfExists(file)
    if (real && real !== file && !UNSAFE_PATH.test(real)) rules.push(`(deny file-write* (literal ${q(real)}))`)
  }

  if (gitCommonDir) {
    rules.push(`(deny file-write* (subpath ${q(path.join(gitCommonDir, "hooks"))}))`)
    rules.push(`(deny file-write* (literal ${q(path.join(gitCommonDir, "config"))}))`)
    rules.push(`(deny file-write* (literal ${q(path.join(gitCommonDir, "config.worktree"))}))`)
    rules.push(`(deny file-write* (regex #"^${escapeRegex(gitCommonDir)}/worktrees/[^/]+/config\\.worktree$"))`)
  }
  return rules
}

export interface OnePasswordSigning {
  executable: string
  socket: string
  readFiles: string[]
}

const DEFAULT_OP_AGENT_SOCKETS = [
  "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock",
  ".1password/agent.sock",
]

function expandHome(input: string, home = os.homedir()): string {
  if (input === "~") return home
  if (input.startsWith("~/")) return path.join(home, input.slice(2))
  return input
}

/** Reads a git config value from the user's global config only (never the untrusted workspace). */
function readGlobalGitConfig(key: string): string | undefined {
  const result = spawnSync("git", ["config", "--global", "--includes", "--get", key], {
    cwd: packageRoot,
    encoding: "utf8",
    timeout: 2000,
    env: {
      PATH: process.env.PATH,
      HOME: os.homedir(),
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    },
  })
  if (result.status !== 0) return undefined
  const value = result.stdout.trim()
  return value || undefined
}

/**
 * The user's global git config files, including `include`/`includeIf` targets that apply to `root`
 * (such as `includeIf "gitdir:~/Projects/work/"` pulling in a file next to the projects). Only the global scope is read,
 * never the workspace's own config.
 */
export function globalGitConfigFiles(root: string, home = os.homedir()): string[] {
  const result = spawnSync("git", ["config", "--global", "--includes", "--list", "--show-origin", "--name-only", "-z"], {
    cwd: root,
    encoding: "utf8",
    timeout: 2000,
    env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME },
  })
  if (result.status !== 0) return []
  const files = new Set<string>()
  // With -z each entry is `file:<path>\0<name>\0`.
  const fields = result.stdout.split("\0")
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i].startsWith("file:")) for (const p of existingReadPaths(fields[i].slice(5), home)) files.add(p)
  }
  return [...files]
}

function isRegularExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function isUnixSocket(file: string): boolean {
  try {
    return fs.statSync(file).isSocket()
  } catch {
    return false
  }
}

function existingReadPaths(candidate: string | undefined, home = os.homedir()): string[] {
  if (!candidate) return []
  const expanded = expandHome(candidate, home)
  if (!path.isAbsolute(expanded) || UNSAFE_PATH.test(expanded)) return []
  const real = realpathIfExists(expanded)
  if (!real || UNSAFE_PATH.test(real)) return []
  try {
    if (!fs.statSync(real).isFile()) return []
  } catch {
    return []
  }
  return real === expanded ? [real] : [expanded, real]
}

/**
 * Detects a working 1Password SSH commit-signing setup from the user's global git config
 * (ignoring any repo-local config). Returns `undefined` if 1Password signing isn't configured
 * or its binary/socket is unavailable.
 */
export function detectOnePasswordSigning(input?: {
  program?: string
  allowedSignersFile?: string
  signingKey?: string
  sockets?: string[]
  home?: string
}): OnePasswordSigning | undefined {
  const home = input?.home ?? os.homedir()
  const programRaw = input ? input.program : readGlobalGitConfig("gpg.ssh.program")
  if (!programRaw) return undefined
  const expanded = expandHome(programRaw, home)
  const resolved = path.isAbsolute(expanded) ? expanded : which(expanded)
  if (!resolved || path.basename(resolved) !== "op-ssh-sign") return undefined
  const executable = realpathIfExists(resolved) ?? resolved
  if (UNSAFE_PATH.test(executable) || !isRegularExecutable(executable)) return undefined

  const socketCandidates = input?.sockets ?? DEFAULT_OP_AGENT_SOCKETS.map((rel) => path.join(home, rel))
  const foundSocket = socketCandidates.find((candidate) => !UNSAFE_PATH.test(candidate) && isUnixSocket(candidate))
  if (!foundSocket) return undefined
  // Resolve the parent directory (realpath on a socket itself throws EOPNOTSUPP on macOS/Bun)
  // while keeping symlinked socket paths like `~/.1password/agent.sock` pointing at their target.
  const dirReal = realpathIfExists(path.dirname(foundSocket))
  let socket = dirReal ? path.join(dirReal, path.basename(foundSocket)) : foundSocket
  try {
    if (fs.lstatSync(socket).isSymbolicLink()) {
      const target = path.resolve(path.dirname(socket), fs.readlinkSync(socket))
      const targetDir = realpathIfExists(path.dirname(target))
      socket = targetDir ? path.join(targetDir, path.basename(target)) : target
    }
  } catch {}
  if (UNSAFE_PATH.test(socket) || !isUnixSocket(socket)) return undefined

  const allowedSigners = input ? input.allowedSignersFile : readGlobalGitConfig("gpg.ssh.allowedsignersfile")
  const signingKey = input ? input.signingKey : readGlobalGitConfig("user.signingkey")
  const keyFile = signingKey && !signingKey.startsWith("key::") && !signingKey.startsWith("ssh-") && !signingKey.startsWith("sk-") ? signingKey : undefined
  const readFiles = [...new Set([...existingReadPaths(allowedSigners, home), ...existingReadPaths(keyFile, home)])]

  return { executable, socket, readFiles }
}

/** Nono command_policies section that mediates `op-ssh-sign` in its own sandbox with access to 1Password's agent socket. */
export function buildOnePasswordCommandPolicies(signing: OnePasswordSigning, tmpDir: string): Record<string, unknown> {
  const sandbox: Record<string, unknown> = {
    fs_read: [".", tmpDir, "/usr/bin"],
    fs_write: [tmpDir],
    environment: { set_vars: { SSH_AUTH_SOCK: signing.socket } },
    unix_socket_bind: [signing.socket],
  }
  if (signing.readFiles.length) sandbox.fs_read_file = signing.readFiles
  return {
    commands: {
      "op-ssh-sign": {
        executable: signing.executable,
        from: {
          session: {
            sandbox,
            invocation_policy: {
              default: "deny",
              allow: [
                { argv: { prefix: ["-Y", "sign", "-n", "git"] } },
                { argv: { prefix: ["-Y", "verify", "-n", "git"] } },
                { argv: { prefix: ["-Y", "check-novalidate", "-n", "git"] } },
                { argv: { prefix: ["-Y", "find-principals"] } },
              ],
            },
          },
        },
      },
    },
  }
}

export interface ToolPreset {
  name: string
  description: string
  fsRead: string[]
  fsWrite?: string[]
  keychainAccess?: "read" | "readwrite"
  allowEnv?: string[]
  allowDomains?: string[]
  /**
   * Invocations refused even when the tool is allowed: ones that print or export the credentials the tool is given.
   * nono accepts one matcher per rule. `contains` matches consecutive arguments anywhere, so global flags before the subcommand
   * (`aws --profile x configure get`) cannot evade it; `prefix` anchors at the first argument and is only safe for tools without such flags.
   */
  denyArgs?: Array<{ prefix?: string[]; contains?: string[]; reason: string }>
}

const CREDENTIAL_EXPORT = "Credential export is blocked in the sandbox"

export const BUILTIN_TOOL_PRESETS: readonly ToolPreset[] = [
  {
    name: "aws",
    description: "AWS CLI (~/.aws credentials & config)",
    fsRead: ["$HOME/.aws"],
    fsWrite: ["$HOME/.aws/sso/cache", "$HOME/.aws/cli/cache"],
    allowEnv: ["AWS_*"],
    allowDomains: ["*.amazonaws.com", "*.aws.amazon.com"],
    denyArgs: [
      { contains: ["configure", "export-credentials"], reason: CREDENTIAL_EXPORT },
      { contains: ["configure", "get"], reason: CREDENTIAL_EXPORT },
    ],
  },
  {
    name: "glab",
    description: "GitLab CLI (~/.config/glab-cli & keychain)",
    fsRead: ["$HOME/.config/glab-cli"],
    keychainAccess: "read",
    allowEnv: ["GITLAB_*", "GLAB_*"],
    allowDomains: ["gitlab.com", "*.gitlab.com"],
    denyArgs: [
      { contains: ["--show-token"], reason: CREDENTIAL_EXPORT },
      { contains: ["config", "get", "token"], reason: CREDENTIAL_EXPORT },
    ],
  },
  {
    name: "gh",
    description: "GitHub CLI (~/.config/gh & keychain)",
    fsRead: ["$HOME/.config/gh"],
    keychainAccess: "read",
    allowEnv: ["GH_*", "GITHUB_*"],
    allowDomains: ["github.com", "api.github.com", "*.githubusercontent.com"],
    denyArgs: [
      { contains: ["auth", "token"], reason: CREDENTIAL_EXPORT },
      { contains: ["--show-token"], reason: CREDENTIAL_EXPORT },
    ],
  },
  {
    name: "kubectl",
    description: "Kubernetes CLI (~/.kube config & contexts)",
    fsRead: ["$HOME/.kube"],
    fsWrite: ["$HOME/.kube/cache"],
    allowEnv: ["KUBECONFIG", "KUBECTL_*"],
    // `config view --raw` prints client certificates and tokens; a rule cannot combine both matchers, so all of `config view` is blocked.
    denyArgs: [{ contains: ["config", "view"], reason: "Kubeconfig export is blocked in the sandbox" }],
  },
  {
    name: "terraform",
    description: "Terraform CLI (~/.terraform.d & ~/.aws)",
    fsRead: ["$HOME/.terraform.d", "$HOME/.aws"],
    allowEnv: ["TF_*", "AWS_*"],
    allowDomains: ["registry.terraform.io", "releases.hashicorp.com", "*.amazonaws.com"],
  },
]

const PRESET_BY_NAME = new Map(BUILTIN_TOOL_PRESETS.map((preset) => [preset.name, preset]))

export interface SandboxPathEntry {
  path: string
  access: "readwrite" | "readonly" | "denied"
  reason: string
}

/** Summarizes the effective filesystem boundaries enforced for `root` (for display in the GUI/CLI). */
export function describeSandboxPaths(input: {
  root?: string
  readDirs?: string[]
  writeDirs?: string[]
}): SandboxPathEntry[] {
  const entries: SandboxPathEntry[] = []
  const home = realpathIfExists(os.homedir()) ?? os.homedir()
  const root = input.root ? (realpathIfExists(input.root) ?? input.root) : undefined

  if (root) {
    entries.push({ path: root, access: "readwrite", reason: "Project root" })
    const common = (() => {
      try {
        return resolveGitCommonDir(root)
      } catch {
        return null
      }
    })()
    if (common) {
      entries.push({ path: common, access: "readwrite", reason: "Git worktree common dir" })
    }
  }

  for (const dir of input.writeDirs ?? []) {
    entries.push({ path: dir, access: "readwrite", reason: "Extra writable directory" })
  }
  if (root) {
    entries.push({ path: projectTempDirPath(root), access: "readwrite", reason: "Private $TMPDIR for this project" })
  }

  for (const dir of input.readDirs ?? []) {
    entries.push({ path: dir, access: "readonly", reason: "Extra read-only directory" })
  }
  entries.push({ path: `${home}/.config/git, ${home}/.gitconfig*`, access: "readonly", reason: "Git configuration" })
  entries.push({ path: "/nix, /opt/homebrew, ~/.local/share/mise, ~/.nvm", access: "readonly", reason: "System & dev runtimes" })

  // Protected paths inside the project root (always read-only even inside the writable root).
  const prefix = root ? `${root}/` : "<project>/"
  for (const [rel, reason] of [
    [".git (directory itself)", "Cannot be renamed or replaced"],
    [".git/hooks", "Protected against malicious git hooks"],
    [".git/config, .git/config.worktree", "Protected against git config tampering"],
    [".opencode", "Protected project OpenCode config/plugins"],
    ["opencode.json*", "Protected project OpenCode config"],
    [".envrc", "Protected direnv script"],
  ] as const) {
    entries.push({ path: `${prefix}${rel}`, access: "readonly", reason })
  }
  entries.push({ path: `${configDir()}, ${stateDir()}`, access: "readonly", reason: "Corral policy & state" })
  entries.push({ path: packageRoot, access: "readonly", reason: "Corral installation" })

  // Explicitly denied host paths.
  for (const [p, reason] of [
    [`${home}/.ssh, ${home}/.gnupg, ${home}/.aws, ${home}/.kube, ${home}/.config/op`, "Credentials (nono deny_credentials; only via mediated tools)"],
    [`${home}/Library/Keychains`, "macOS Keychains (only via mediated tools with keychain_access)"],
    ["/tmp, /private/tmp, /var/folders", "Host temp directories (each project gets its own $TMPDIR)"],
    [`${home}/Library/Preferences, ${home}/.cache, ${home}/Library/Caches`, "Host preferences & shared caches"],
    ["Everything else under $HOME", "Default-deny outside granted directories"],
  ] as const) {
    entries.push({ path: p, access: "denied", reason })
  }

  return entries
}

/** Existing directories among `patterns`; a symlinked one is listed under both its own and its real path so lookups through the link work. */
function expandExistingDirs(patterns: readonly string[], home = os.homedir()): string[] {
  const out: string[] = []
  for (const raw of patterns) {
    const resolved = raw.replace(/^\$HOME\b/, home)
    const real = realpathIfExists(resolved)
    if (!real || UNSAFE_PATH.test(real) || UNSAFE_PATH.test(resolved)) continue
    try {
      if (!fs.statSync(real).isDirectory()) continue
    } catch {
      continue
    }
    if (resolved !== real) out.push(resolved)
    out.push(real)
  }
  return [...new Set(out)]
}

// System binaries (`/usr/bin/security` for keychain lookups, `/usr/bin/git`) and the Nix/mise/Homebrew profiles tools find `git` and friends through.
const MEDIATED_RUNTIME_DIRS = [
  "/bin",
  "/sbin",
  "/usr/bin",
  "/usr/sbin",
  "/usr/libexec",
  "/nix",
  "/opt/homebrew",
  "/usr/local",
  "/run/current-system",
  "/etc/profiles/per-user",
  "$HOME/.nix-profile",
  "$HOME/.local/state/nix/profiles",
  "$HOME/.local/share/mise",
]

/**
 * Builds nono `command_policies` combining optional 1Password signing with configured CLI tool policies.
 * Tools configured as `allow`, `ask`, or `deny` are mediated in their own sub-sandbox so credentials
 * stay isolated from the agent shell.
 */
export function buildCommandPolicies(input: {
  root: string
  signing?: OnePasswordSigning
  tools?: Record<string, "allow" | "ask" | "deny">
  approvalSocket?: string
  readDirs?: string[]
  writeDirs?: string[]
  networkPolicy?: { allow: string[]; unknown: "allow" | "ask" | "deny"; localhost: boolean }
  home?: string
}): Record<string, unknown> | undefined {
  const commands: Record<string, unknown> = {}
  const home = input.home ?? os.homedir()
  const root = realpathIfExists(input.root) ?? input.root
  const tmpDir = projectTempDir(root)
  const runtimeReadDirs = expandExistingDirs(MEDIATED_RUNTIME_DIRS, home)
  // Tools such as glab run git, which fails outright on an unreadable config include.
  const gitConfigFiles = globalGitConfigFiles(root, home)

  if (input.signing) {
    const op = buildOnePasswordCommandPolicies(input.signing, tmpDir)
    Object.assign(commands, (op as { commands: Record<string, unknown> }).commands)
  }

  // A mediated command's sub-sandbox does not inherit the session's seatbelt denies (verified with nono 0.83:
  // it could write `.git/hooks` and `.opencode`), so the same protected-path rules are applied to each of them.
  let seatbeltRules: string[] | undefined
  let needsApprovalBackend = false
  for (const [name, mode] of Object.entries(input.tools ?? {})) {
    if (name === "op-ssh-sign") continue
    const found = which(name)
    if (!found) continue
    const executable = realpathIfExists(found) ?? found
    if (UNSAFE_PATH.test(executable) || !isRegularExecutable(executable)) continue
    // nono rejects mediated executables that live inside a writable path of the session sandbox.
    if (executable === root || executable.startsWith(root + path.sep)) continue

    const preset = PRESET_BY_NAME.get(name)
    const fsRead = [".", tmpDir, ...runtimeReadDirs, ...(input.readDirs ?? []), ...expandExistingDirs(preset?.fsRead ?? [], home)]
    const fsWrite = [".", tmpDir, ...(input.writeDirs ?? []), ...expandExistingDirs(preset?.fsWrite ?? [], home)]
    const sandbox: Record<string, unknown> = {
      fs_read: [...new Set(fsRead)],
      fs_write: [...new Set(fsWrite)],
    }
    if (gitConfigFiles.length) sandbox.fs_read_file = gitConfigFiles

    // Route mediated tool traffic through nono's proxy (never allow_all) so session deny_domain rules always apply.
    // Domains are derived from the user's network policy plus any preset-specific service domains.
    // An empty `allow_domain` blocks all egress (verified with nono 0.83); `{ block: true }` is not valid here.
    const domains = new Set<string>(input.networkPolicy?.allow ?? [])
    for (const d of preset?.allowDomains ?? []) domains.add(d)
    if (input.networkPolicy?.unknown === "allow") domains.add("*")
    sandbox.network = { allow_domain: [...domains] }

    if (!seatbeltRules) {
      const gitCommonDir = resolveGitCommonDir(root)
      seatbeltRules = buildSeatbeltRules(root, gitCommonDir, undefined, [
        root,
        ...(gitCommonDir ? [gitCommonDir] : []),
        ...(input.readDirs ?? []),
        ...(input.writeDirs ?? []),
      ])
    }
    sandbox.unsafe_macos_seatbelt_rules = seatbeltRules

    if (preset?.keychainAccess) sandbox.keychain_access = preset.keychainAccess
    // nono does not pass `TMPDIR` on to a mediated command, which would leave it pointing at nothing (or the denied host temp dir).
    sandbox.environment = { ...(preset?.allowEnv?.length && { allow_vars: ["*", ...preset.allowEnv] }), set_vars: { TMPDIR: tmpDir } }

    const decision = mode === "allow" ? "allow" : mode === "ask" && input.approvalSocket ? "approve" : "deny"
    if (decision === "approve") needsApprovalBackend = true

    // `deny` rules win over every default, so they also apply to allowed and approved tools.
    const invocationPolicy: Record<string, unknown> = { default: decision }
    if (decision !== "deny" && preset?.denyArgs?.length) {
      invocationPolicy.deny = preset.denyArgs.map(({ prefix, contains, reason }) => ({ argv: { ...(prefix && { prefix }), ...(contains && { contains }) }, reason }))
    }

    commands[name] = { executable, from: { session: { sandbox, invocation_policy: invocationPolicy } } }
  }

  if (!Object.keys(commands).length) return undefined
  const result: Record<string, unknown> = { commands }
  if (needsApprovalBackend && input.approvalSocket) {
    result.approval_backends = {
      corral: { type: "webhook", url: `unix://${input.approvalSocket}`, timeout_secs: 120 },
    }
    result.approval_defaults = { backend: "corral" }
  }
  return result
}

/** Writes the per-root nono profile (content-addressed, so concurrent writers agree) and returns its path. */
export function writeRuntimeProfile(
  root: string,
  gitCommonDir: string | null,
  network: Record<string, unknown>,
  commandPolicies?: Record<string, unknown>,
  extraDirs?: { readDirs?: string[]; writeDirs?: string[]; rootAccess?: "readwrite" | "none" },
  credentialCapture?: Record<string, unknown>,
): string {
  const dir = profileDir()
  const tmpDir = projectTempDir(root)
  const extraRead = (extraDirs?.readDirs ?? []).filter((p) => !UNSAFE_PATH.test(p))
  const extraWrite = (extraDirs?.writeDirs ?? []).filter((p) => !UNSAFE_PATH.test(p))
  const granted = [
    ...(extraDirs?.rootAccess === "none" ? [] : [root]),
    ...(gitCommonDir ? [gitCommonDir] : []),
    ...extraRead,
    ...extraWrite,
  ]
  const filesystem: Record<string, unknown> = {
    read: [...new Set(["$HOME/.config/git", packageRoot, ...extraRead])],
    read_file: [...new Set(["$HOME/.gitconfig.local", ...globalGitConfigFiles(root)])],
    // `system_write_macos` is excluded below: it would grant every macOS temp directory. Only `/dev` and the project's own `$TMPDIR` are needed.
    allow: [...new Set(["/dev", tmpDir, ...extraWrite])],
  }
  const profile: Record<string, unknown> = {
    extends: "default",
    meta: { name: "corral-runtime", description: "Corral per-root runtime sandbox profile" },
    groups: {
      include: ["node_runtime", "mise_manager", "nix_runtime", "git_config", "homebrew_macos"],
      exclude: ["system_write_macos"],
    },
    filesystem,
    workdir: { access: "none" },
    network,
    unsafe_macos_seatbelt_rules: buildSeatbeltRules(root, gitCommonDir, dir, granted),
  }
  if (commandPolicies) profile.command_policies = commandPolicies
  if (credentialCapture && Object.keys(credentialCapture).length) profile.credential_capture = credentialCapture
  const json = JSON.stringify(profile, null, 2)
  const file = path.join(dir, createHash("sha256").update(json).digest("hex").slice(0, 16) + ".json")
  if (readSmallRegularFile(file, 1 << 20) !== json) {
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`
    fs.writeFileSync(tmp, json, { mode: 0o600 })
    fs.renameSync(tmp, file)
  }
  return file
}

const SECRET_NAME = /(^|_)(API_?KEY|KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|AUTH_TOKEN|ACCESS_KEY)($|_)/i
const SECRET_PREFIX = /^(OPENAI|ANTHROPIC|REQUESTY|OPENROUTER)_/i
const SECRET_EXACT = new Set(["DATABASE_URL", "SSH_AUTH_SOCK"])

export function isSecretEnvName(name: string): boolean {
  return SECRET_NAME.test(name) || SECRET_PREFIX.test(name) || SECRET_EXACT.has(name.toUpperCase())
}

/** Drops secret-looking variables, corral's own handoff variables and nono's `NONO_*` controls (an inherited `NONO_ALLOW_NET` would lift the network policy). */
export function scrubEnv(
  env: Record<string, string | undefined>,
  keep: readonly string[] = [],
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("CORRAL_") || name.startsWith("NONO_")) continue
    if (isSecretEnvName(name) && !keep.includes(name)) continue
    result[name] = value
  }
  return result
}

export function findNono(options: SandboxOptions = {}): string {
  const explicit = options.nonoBin ?? process.env.CORRAL_NONO_BIN
  const candidate = explicit ?? which("nono") ?? "/opt/homebrew/bin/nono"
  try {
    fs.accessSync(candidate, fs.constants.X_OK)
  } catch {
    throw new CorralError(`nono not found or not executable (${candidate}); install it or set CORRAL_NONO_BIN`)
  }
  return candidate
}

export interface NonoCommand {
  bin: string
  args: string[]
  profilePath: string
  root: string
  /** The `TMPDIR` to give the sandboxed process: the only temp directory it can use. */
  tmpDir: string
}

/** Appends a git config override via GIT_CONFIG_COUNT/KEY_n/VALUE_n without clobbering existing entries. */
export function appendGitConfigEnv(env: Record<string, string>, key: string, value: string): Record<string, string> {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10)
  const count = Number.isInteger(parsed) && parsed > 0 ? parsed : 0
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  }
}

/** Single source of truth for nono invocations. Throws on anything unexpected: callers must not fall back. */
export function buildNonoCommand(input: {
  root: string
  command: string
  args?: string[]
  readFiles?: string[]
  readDirs?: string[]
  writeDirs?: string[]
  /** The profile's `network` section. */
  network: Record<string, unknown>
  /** Optional `command_policies` section (e.g. mediated 1Password signing or CLI tools). */
  commandPolicies?: Record<string, unknown>
  /** Optional `credential_capture` section for host-side `cmd://` credential sources. */
  credentialCapture?: Record<string, unknown>
  /** `none` grants nothing inside `root` (and its git common dir); the root is still validated. Defaults to `readwrite`. */
  rootAccess?: "readwrite" | "none"
  options?: SandboxOptions
}): NonoCommand {
  const options = input.options ?? {}
  if (process.platform !== "darwin") throw new CorralError("corral only supports macOS")
  const bin = findNono(options)
  const root = validateRoot(input.root, options)
  const gitCommonDir = input.rootAccess === "none" ? null : resolveGitCommonDir(root)
  const tmpDir = projectTempDir(root)
  const profilePath = writeRuntimeProfile(
    root,
    gitCommonDir,
    input.network,
    input.commandPolicies,
    {
      readDirs: input.readDirs,
      writeDirs: input.writeDirs,
      rootAccess: input.rootAccess,
    },
    input.credentialCapture,
  )
  return {
    bin,
    profilePath,
    root,
    tmpDir,
    args: [
      "run",
      "--silent",
      "--no-diagnostics",
      "--profile",
      profilePath,
      ...(input.readFiles ?? []).flatMap((file) => ["--read-file", file]),
      ...(input.rootAccess === "none" ? [] : ["--allow", root]),
      ...(gitCommonDir ? ["--allow", gitCommonDir] : []),
      "--",
      input.command,
      ...(input.args ?? []),
    ],
  }
}
