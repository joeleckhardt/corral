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

/** Runtime profiles live outside $TMPDIR and the workspace, so a sandboxed child cannot rewrite them. */
function profileDir(): string {
  const dir = path.join(os.homedir(), ".local/state/corral/profiles")
  if (UNSAFE_PATH.test(dir)) throw new CorralError(`profile directory contains unsupported characters: ${dir}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
    throw new CorralError(`${dir} must be a private directory owned by the current user`)
  }
  return fs.realpathSync(dir)
}

/** macOS Seatbelt rules that keep config-like files read-only inside the writable root. */
export function buildSeatbeltRules(root: string, gitCommonDir?: string | null, protectedDir = profileDir()): string[] {
  const q = JSON.stringify
  const packageReal = fs.realpathSync(packageRoot)
  if (UNSAFE_PATH.test(packageReal)) throw new CorralError(`corral install path contains unsupported characters: ${packageReal}`)
  const corralDirs = [configDir(), stateDir()].map((dir) => realpathIfExists(dir) ?? dir)
  for (const dir of corralDirs) {
    if (UNSAFE_PATH.test(dir)) throw new CorralError(`corral directory contains unsupported characters: ${dir}`)
  }
  const rules = [
    `(deny file-write* (subpath ${q(protectedDir)}))`,
    ...corralDirs.map((dir) => `(deny file-write* (subpath ${q(dir)}))`),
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

/** Writes the per-root nono profile (content-addressed, so concurrent writers agree) and returns its path. */
export function writeRuntimeProfile(root: string, gitCommonDir: string | null, network: Record<string, unknown>): string {
  const dir = profileDir()
  const profile = {
    extends: "default",
    meta: { name: "corral-runtime", description: "Corral per-root runtime sandbox profile" },
    groups: {
      include: ["node_runtime", "mise_manager", "nix_runtime", "git_config", "user_caches_macos", "homebrew_macos"],
    },
    filesystem: {
      read: ["$HOME/.config/git", packageRoot],
      read_file: ["$HOME/.gitconfig.local"],
    },
    workdir: { access: "none" },
    network,
    unsafe_macos_seatbelt_rules: buildSeatbeltRules(root, gitCommonDir, dir),
  }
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
}

/** Single source of truth for nono invocations. Throws on anything unexpected: callers must not fall back. */
export function buildNonoCommand(input: {
  root: string
  command: string
  args?: string[]
  readFiles?: string[]
  /** The profile's `network` section. */
  network: Record<string, unknown>
  options?: SandboxOptions
}): NonoCommand {
  const options = input.options ?? {}
  if (process.platform !== "darwin") throw new CorralError("corral only supports macOS")
  const bin = findNono(options)
  const root = validateRoot(input.root, options)
  const gitCommonDir = resolveGitCommonDir(root)
  const profilePath = writeRuntimeProfile(root, gitCommonDir, input.network)
  return {
    bin,
    profilePath,
    root,
    args: [
      "run",
      "--silent",
      "--no-diagnostics",
      "--profile",
      profilePath,
      ...(input.readFiles ?? []).flatMap((file) => ["--read-file", file]),
      "--allow",
      root,
      ...(gitCommonDir ? ["--allow", gitCommonDir] : []),
      "--",
      input.command,
      ...(input.args ?? []),
    ],
  }
}
