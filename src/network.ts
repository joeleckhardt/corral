import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import { isIP } from "node:net"
import os from "node:os"
import path from "node:path"
import {
  buildNonoCredentials,
  CREDENTIAL_MODES,
  isValidCredentialName,
  isValidEnvVarName,
  isValidHeaderName,
  isValidPhantomFormat,
  isValidUpstream,
  parseEndpointRule,
  type CredentialMode,
  type CredentialPolicy,
  type CredentialSource,
} from "./credentials.ts"
import { isConcreteHost } from "./host.ts"
import { CorralError } from "./sandbox.ts"
import { configDir, POLICY_NAME, stateDir } from "./xdg.ts"

export type { CredentialMode, CredentialPolicy, CredentialSource }

const PRESETS = ["none", "minimal", "developer", "claude-code", "codex", "opencode", "enterprise"]
const UNKNOWN = ["allow", "ask", "deny"]
const MAX_FILE = 64 * 1024
const MAX_SOCKET_PATH = 103
const TIMEOUT_SECS = 120
const LOOPBACK = ["localhost", "*.localhost", "127.0.0.1", "::1", "0.0.0.0"]

export type ToolMode = "allow" | "ask" | "deny"
export type McpMode = "sandbox" | "host" | "deny"
const MCP_MODES = ["sandbox", "host", "deny"]

export interface Policy {
  preset: string
  allow: string[]
  deny: string[]
  unknown: "allow" | "ask" | "deny"
  localhost: boolean
  readDirs: string[]
  writeDirs: string[]
  tools: Record<string, ToolMode>
  /** Per MCP server name; servers not listed run `sandbox`ed. */
  mcp: Record<string, McpMode>
  /** Proxy-injected API credentials (never store secret values here — only names, sources and endpoint rules). */
  credentials: Record<string, CredentialPolicy>
  /** OpenCode's Code Mode `execute` tool. */
  execute: ToolMode
  websearch: ToolMode
}

export type Overrides = Partial<Policy>

export const configFile = () => path.join(configDir(), POLICY_NAME)
export const overridesFile = () => path.join(stateDir(), POLICY_NAME)
export const logFile = () => path.join(stateDir(), "access-log.jsonl")

function normalizeRoot(root: string): string {
  try {
    return fs.realpathSync(root)
  } catch {
    return path.resolve(root)
  }
}

export function projectOverridesFile(root: string): string {
  const hash = createHash("sha256").update(normalizeRoot(root)).digest("hex").slice(0, 16)
  return path.join(stateDir(), "projects", `${hash}.json`)
}

export { isConcreteHost }

const LABEL = /^[a-z0-9_-]+$/i

/** Hostname patterns only: `*`, `*.example.com`, `a.*.example.com` (a whole-label `*`), hostnames, IPv4 and IPv6 (bracketed or not). */
function validHost(entry: string): boolean {
  if (entry === "*") return true
  const bare = entry.replace(/^\[(.*)\]$/, "$1")
  if (isIP(bare)) return true
  return entry.split(".").every((label) => label === "*" || LABEL.test(label))
}

function entries(file: string, key: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && validHost(item))) {
    throw new CorralError(`${file}: "${key}" must be an array of hostname patterns (example.com, *.example.com, an IP address or *)`)
  }
  return value
}

const bareHost = (host: string) => host.toLowerCase().replace(/^\[(.*)\]$/, "$1")

/** Case-insensitive match of `host` against a pattern from `entries`: a leading `*.` matches subdomains only, any other `*` label exactly one label. */
export function matchHost(pattern: string, host: string): boolean {
  if (pattern === "*") return true
  const name = bareHost(host)
  if (isIP(bareHost(pattern))) return bareHost(pattern) === name
  const labels = pattern.toLowerCase().split(".")
  const lead = labels[0] === "*" ? "(?:[^.]+\\.)+" : ""
  const rest = (lead ? labels.slice(1) : labels).map((label) => (label === "*" ? "[^.]+" : label.replace(/[^a-z0-9_*-]/g, "\\$&")))
  return new RegExp(`^${lead}${rest.join("\\.")}$`).test(name)
}

/** Loopback and unspecified addresses, in any spelling the URL parser normalises. */
export function isLoopbackHost(host: string): boolean {
  const raw = bareHost(host).replace(/\.$/, "")
  let name: string
  try {
    name = new URL(`http://${raw.includes(":") ? `[${raw}]` : raw}`).hostname.replace(/^\[(.*)\]$/, "$1")
  } catch {
    return false
  }
  if (name === "localhost" || name.endsWith(".localhost")) return true
  if (isIP(name) === 4) return name.startsWith("127.") || name === "0.0.0.0"
  return name === "::1" || name === "::" || /^::ffff:(7f[0-9a-f]{2}:|0:0$)/.test(name)
}

/** Why the current policy refuses `host` regardless of the allow list and `unknown`, if it does. */
export function refusedBy(policy: Policy, host: string): "deny_list" | "localhost" | undefined {
  if (policy.deny.some((pattern) => matchHost(pattern, host))) return "deny_list"
  if (!policy.localhost && isLoopbackHost(host)) return "localhost"
}

const TOOL_NAME = /^[a-z0-9][a-z0-9._+-]*$/i
const MCP_NAME = /^[a-z0-9][\w.:@+-]*$/i
const UNSAFE_DIR_CHAR = /["\\\x00-\x1f]/

export function isValidToolName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && name !== "." && name !== ".." && name !== "session" && TOOL_NAME.test(name)
}

export function isValidMcpName(name: string): boolean {
  return name.length <= 64 && MCP_NAME.test(name)
}

/** How `name` runs under `policy`: unconfigured servers are sandboxed. */
export function mcpMode(policy: Policy, name: string): McpMode {
  return Object.hasOwn(policy.mcp, name) ? policy.mcp[name]! : "sandbox"
}

export function normalizeExtraDir(raw: string): string {
  const expanded = raw === "~" ? os.homedir() : raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw
  if (!path.isAbsolute(expanded)) throw new CorralError(`directory must be an absolute path: ${raw}`)
  if (UNSAFE_DIR_CHAR.test(expanded)) throw new CorralError(`directory contains unsupported characters: ${raw}`)
  const resolved = path.resolve(expanded)
  const home = (() => {
    try {
      return fs.realpathSync(os.homedir())
    } catch {
      return os.homedir()
    }
  })()
  const real = (() => {
    try {
      return fs.realpathSync(resolved)
    } catch {
      return resolved
    }
  })()
  if (real === path.parse(real).root || real === home || home.startsWith(real + path.sep)) {
    throw new CorralError(`refusing to grant ${raw}: it is /, your home directory, or a parent of your home directory`)
  }
  const forbidden = [
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
    path.join(home, ".config/op"),
    path.join(home, ".kube"),
    path.join(home, ".config/gh"),
    path.join(home, ".config/glab-cli"),
    path.join(home, "Library/Keychains"),
    path.join(home, ".docker"),
    path.join(home, ".terraform.d"),
    configDir(),
    stateDir(),
  ]
  for (const deny of forbidden) {
    const denyReal = (() => {
      try {
        return fs.realpathSync(deny)
      } catch {
        return deny
      }
    })()
    if (real === denyReal || real.startsWith(denyReal + path.sep) || denyReal.startsWith(real + path.sep)) {
      throw new CorralError(`refusing to grant protected directory: ${raw}`)
    }
  }
  return real
}

function dirEntries(file: string, key: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new CorralError(`${file}: "${key}" must be an array of directory paths`)
  }
  return value.map((item) => {
    try {
      return normalizeExtraDir(item)
    } catch (error) {
      throw new CorralError(`${file}: "${key}": ${(error as Error).message}`)
    }
  })
}

function toolEntries(file: string, value: unknown): Record<string, ToolMode> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CorralError(`${file}: "tools" must be an object mapping tool names to allow, ask or deny`)
  }
  const out: Record<string, ToolMode> = {}
  for (const [name, mode] of Object.entries(value as Record<string, unknown>)) {
    if (!isValidToolName(name)) throw new CorralError(`${file}: invalid tool name "${name}"`)
    if (typeof mode !== "string" || !UNKNOWN.includes(mode)) {
      throw new CorralError(`${file}: tools["${name}"] must be one of ${UNKNOWN.join(", ")}`)
    }
    out[name] = mode as ToolMode
  }
  return out
}

function mcpEntries(file: string, value: unknown): Record<string, McpMode> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CorralError(`${file}: "mcp" must be an object mapping MCP server names to ${MCP_MODES.join(", ")}`)
  }
  const out: Record<string, McpMode> = {}
  for (const [name, mode] of Object.entries(value as Record<string, unknown>)) {
    if (!isValidMcpName(name)) throw new CorralError(`${file}: invalid MCP server name "${name}"`)
    if (typeof mode !== "string" || !MCP_MODES.includes(mode)) throw new CorralError(`${file}: mcp["${name}"] must be one of ${MCP_MODES.join(", ")}`)
    out[name] = mode as McpMode
  }
  return out
}

function credentialSource(file: string, name: string, value: unknown): CredentialSource {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CorralError(`${file}: credentials["${name}"].source must be an object`)
  }
  const raw = value as Record<string, unknown>
  if (raw.type === "keychain") return { type: "keychain" }
  if (raw.type === "op") {
    if (typeof raw.ref !== "string" || !raw.ref.startsWith("op://") || raw.ref.length < 8) {
      throw new CorralError(`${file}: credentials["${name}"].source.ref must be an op:// reference`)
    }
    return { type: "op", ref: raw.ref }
  }
  if (raw.type === "env") {
    if (typeof raw.name !== "string" || !isValidEnvVarName(raw.name)) {
      throw new CorralError(`${file}: credentials["${name}"].source.name must be a valid environment variable name`)
    }
    return { type: "env", name: raw.name }
  }
  if (raw.type === "command") {
    if (!Array.isArray(raw.command) || raw.command.length === 0 || !raw.command.every((c) => typeof c === "string" && c.length > 0)) {
      throw new CorralError(`${file}: credentials["${name}"].source.command must be a non-empty array of strings`)
    }
    return { type: "command", command: raw.command }
  }
  throw new CorralError(`${file}: credentials["${name}"].source.type must be keychain, op, env or command`)
}

function credentialEntries(file: string, value: unknown): Record<string, CredentialPolicy> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CorralError(`${file}: "credentials" must be an object mapping service names to credential policies`)
  }
  const out: Record<string, CredentialPolicy> = {}
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    if (!isValidCredentialName(name)) throw new CorralError(`${file}: invalid credential name "${name}"`)
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new CorralError(`${file}: credentials["${name}"] must be an object`)
    }
    const raw = item as Record<string, unknown>
    for (const key of Object.keys(raw)) {
      if (!["mode", "source", "upstream", "envVar", "header", "format", "phantomFormat", "allowEndpoints"].includes(key)) {
        throw new CorralError(`${file}: credentials["${name}"]: unknown key "${key}"`)
      }
    }
    if (typeof raw.mode !== "string" || !(CREDENTIAL_MODES as readonly string[]).includes(raw.mode)) {
      throw new CorralError(`${file}: credentials["${name}"].mode must be one of ${CREDENTIAL_MODES.join(", ")}`)
    }
    const entry: CredentialPolicy = { mode: raw.mode as CredentialMode }
    if (raw.source !== undefined) entry.source = credentialSource(file, name, raw.source)
    if (raw.upstream !== undefined) {
      if (typeof raw.upstream !== "string" || !isValidUpstream(raw.upstream)) {
        throw new CorralError(`${file}: credentials["${name}"].upstream must be an https:// URL (or http:// for localhost)`)
      }
      entry.upstream = raw.upstream
    }
    if (raw.envVar !== undefined) {
      if (typeof raw.envVar !== "string" || !isValidEnvVarName(raw.envVar)) {
        throw new CorralError(`${file}: credentials["${name}"].envVar must be an environment variable name`)
      }
      entry.envVar = raw.envVar
    }
    if (raw.header !== undefined) {
      if (typeof raw.header !== "string" || !isValidHeaderName(raw.header)) {
        throw new CorralError(`${file}: credentials["${name}"].header must be a valid HTTP header name`)
      }
      entry.header = raw.header
    }
    if (raw.format !== undefined) {
      if (typeof raw.format !== "string" || !raw.format.includes("{}") || raw.format.length > 128) {
        throw new CorralError(`${file}: credentials["${name}"].format must be a template containing "{}"`)
      }
      entry.format = raw.format
    }
    if (raw.phantomFormat !== undefined) {
      if (typeof raw.phantomFormat !== "string" || !isValidPhantomFormat(raw.phantomFormat)) {
        throw new CorralError(`${file}: credentials["${name}"].phantomFormat must look like "prefix_{}"`)
      }
      entry.phantomFormat = raw.phantomFormat
    }
    if (raw.allowEndpoints !== undefined) {
      if (!Array.isArray(raw.allowEndpoints) || !raw.allowEndpoints.every((r) => typeof r === "string" && parseEndpointRule(r) !== null)) {
        throw new CorralError(`${file}: credentials["${name}"].allowEndpoints must be an array of "METHOD:/path/pattern" rules`)
      }
      entry.allowEndpoints = raw.allowEndpoints
    }
    out[name] = entry
  }
  return out
}

function toolMode(file: string, key: string, value: unknown): ToolMode {
  if (typeof value !== "string" || !UNKNOWN.includes(value)) throw new CorralError(`${file}: "${key}" must be one of ${UNKNOWN.join(", ")}`)
  return value as ToolMode
}

/** Throws a CorralError naming `file` for anything that is not a valid policy file. */
function validate(file: string, value: unknown): Overrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CorralError(`${file}: expected a JSON object`)
  const raw = value as Record<string, unknown>
  const result: Overrides = {}
  for (const key of Object.keys(raw)) {
    if (!["preset", "allow", "deny", "unknown", "localhost", "readDirs", "writeDirs", "tools", "mcp", "credentials", "execute", "websearch"].includes(key)) {
      throw new CorralError(`${file}: unknown key "${key}"`)
    }
  }
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !PRESETS.includes(raw.preset)) throw new CorralError(`${file}: "preset" must be one of ${PRESETS.join(", ")}`)
    result.preset = raw.preset
  }
  if (raw.allow !== undefined) result.allow = entries(file, "allow", raw.allow)
  if (raw.deny !== undefined) result.deny = entries(file, "deny", raw.deny)
  if (raw.unknown !== undefined) {
    if (typeof raw.unknown !== "string" || !UNKNOWN.includes(raw.unknown)) throw new CorralError(`${file}: "unknown" must be one of ${UNKNOWN.join(", ")}`)
    result.unknown = raw.unknown as Policy["unknown"]
  }
  if (raw.localhost !== undefined) {
    if (typeof raw.localhost !== "boolean") throw new CorralError(`${file}: "localhost" must be true or false`)
    result.localhost = raw.localhost
  }
  if (raw.readDirs !== undefined) result.readDirs = dirEntries(file, "readDirs", raw.readDirs)
  if (raw.writeDirs !== undefined) result.writeDirs = dirEntries(file, "writeDirs", raw.writeDirs)
  if (raw.tools !== undefined) result.tools = toolEntries(file, raw.tools)
  if (raw.mcp !== undefined) result.mcp = mcpEntries(file, raw.mcp)
  if (raw.credentials !== undefined) result.credentials = credentialEntries(file, raw.credentials)
  if (raw.execute !== undefined) result.execute = toolMode(file, "execute", raw.execute)
  if (raw.websearch !== undefined) result.websearch = toolMode(file, "websearch", raw.websearch)
  return result
}

/** A missing file is an empty policy; anything unreadable or invalid throws. Symlinks are followed. */
function readPolicyFile(file: string): Overrides {
  const unreadable = (reason: string) => new CorralError(`cannot read ${file}: ${reason}`)
  try {
    fs.lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw unreadable((error as Error).message)
  }
  let text: string
  let fd: number | undefined
  try {
    // O_NONBLOCK keeps a FIFO from blocking the open, and fstat then rejects it.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    if (!fs.fstatSync(fd).isFile()) throw unreadable("not a regular file")
    const buffer = Buffer.alloc(MAX_FILE + 1)
    let length = 0
    for (let n = 1; n > 0 && length < buffer.length; length += n) n = fs.readSync(fd, buffer, length, buffer.length - length, length)
    if (length > MAX_FILE) throw new CorralError(`${file} is larger than ${MAX_FILE} bytes`)
    text = buffer.toString("utf8", 0, length)
  } catch (error) {
    if (error instanceof CorralError) throw error
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw unreadable("dangling symlink")
    throw unreadable((error as Error).message)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new CorralError(`${file}: invalid JSON: ${(error as Error).message}`)
  }
  return validate(file, value)
}

const union = (...lists: (string[] | undefined)[]) => [...new Set(lists.flatMap((list) => list ?? []))]

export const readConfig = () => readPolicyFile(configFile())
export const readOverrides = () => readPolicyFile(overridesFile())
export const readProjectOverrides = (root: string) => readPolicyFile(projectOverridesFile(root))

function mergeCredentials(
  ...maps: (Record<string, CredentialPolicy> | undefined)[]
): Record<string, CredentialPolicy> {
  const out: Record<string, CredentialPolicy> = {}
  for (const map of maps) {
    if (!map) continue
    for (const [name, entry] of Object.entries(map)) {
      const prev = out[name]
      out[name] = prev
        ? {
            ...prev,
            ...entry,
            ...(prev.allowEndpoints || entry.allowEndpoints
              ? { allowEndpoints: union(prev.allowEndpoints, entry.allowEndpoints) }
              : {}),
          }
        : { ...entry }
    }
  }
  return out
}

export function loadPolicy(root?: string): Policy {
  const config = readConfig()
  const overrides = readOverrides()
  const project = root ? readProjectOverrides(root) : {}
  return {
    preset: project.preset ?? overrides.preset ?? config.preset ?? "developer",
    allow: union(config.allow, overrides.allow, project.allow),
    deny: union(config.deny, overrides.deny, project.deny),
    unknown: project.unknown ?? overrides.unknown ?? config.unknown ?? "allow",
    localhost: project.localhost ?? overrides.localhost ?? config.localhost ?? true,
    readDirs: union(config.readDirs, overrides.readDirs, project.readDirs),
    writeDirs: union(config.writeDirs, overrides.writeDirs, project.writeDirs),
    tools: { ...(config.tools ?? {}), ...(overrides.tools ?? {}), ...(project.tools ?? {}) },
    mcp: { ...(config.mcp ?? {}), ...(overrides.mcp ?? {}), ...(project.mcp ?? {}) },
    credentials: mergeCredentials(config.credentials, overrides.credentials, project.credentials),
    execute: project.execute ?? overrides.execute ?? config.execute ?? "ask",
    websearch: project.websearch ?? overrides.websearch ?? config.websearch ?? "allow",
  }
}

/** The `network` section of a nono profile. Without an approval socket, unknown hosts are denied unless the policy allows them. */
export function nonoNetwork(policy: Policy, socket?: string): Record<string, unknown> {
  const creds = buildNonoCredentials(policy.credentials, socket)
  const allow = policy.unknown === "allow" && !socket ? [...policy.allow, "*"] : policy.allow
  if (!socket && policy.preset === "none" && !allow.length && !creds.credentialNames.length) {
    // A deny list alone starts a proxy without a domain filter, and open_port alone starts none, so block explicitly.
    return policy.localhost ? { block: true, open_port: [0] } : { block: true }
  }
  const deny = policy.localhost ? policy.deny : union(policy.deny, LOOPBACK)
  const network: Record<string, unknown> = {}
  if (policy.preset !== "none") network.network_profile = policy.preset
  if (allow.length) network.allow_domain = allow
  if (deny.length) network.deny_domain = deny
  if (policy.localhost) network.open_port = [0]
  if (creds.credentialNames.length) {
    network.credentials = creds.credentialNames
    network.custom_credentials = creds.customCredentials
  }
  if (socket) {
    network.approval_backends = { corral: { type: "webhook", url: `unix://${socket}`, timeout_secs: TIMEOUT_SECS } }
    network.approval_defaults = { backend: "corral" }
  }
  return network
}

export type AskResult = "allow_once" | "allow_session" | "deny" | undefined
export interface AskRequest {
  kind: "network" | "command" | "tool" | "endpoint"
  root: string
  host?: string
  port?: number
  command?: string
  args?: string[]
  route?: string
  method?: string
  path?: string
  upstream?: string
  /** Aborts when nono stopped waiting for the answer. */
  signal?: AbortSignal
}

export interface ApprovalServer {
  socket: string
  close(): Promise<void>
}

export function appendLog(entry: {
  kind?: "network" | "command" | "tool" | "endpoint"
  root: string
  host?: string
  port?: number
  command?: string
  args?: string[]
  route?: string
  method?: string
  path?: string
  upstream?: string
  decision: string
  mode: string
}): void {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  fs.appendFileSync(logFile(), JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 })
}

export function readLog(count: number): string[] {
  try {
    return fs.readFileSync(logFile(), "utf8").split("\n").filter(Boolean).slice(-count)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ""
    req.setEncoding("utf8")
    req.on("data", (chunk: string) => {
      body += chunk
      if (body.length > MAX_FILE) req.destroy(new Error("request too large"))
    })
    req.on("end", () => resolve(body))
    req.on("error", reject)
  })
}

/** Answers nono's approval webhook for hosts outside the allow list, applying the current policy to each request. */
export async function startApprovalServer(input: { root: string; ask?: (request: AskRequest) => Promise<AskResult> }): Promise<ApprovalServer> {
  const dir = path.join(stateDir(), "s")
  const socket = path.join(dir, `${randomBytes(4).toString("hex")}.sock`)
  if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) throw new CorralError(`approval socket path is too long: ${socket}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const decide = async (request: any, signal: AbortSignal): Promise<string> => {
    const req = request?.request ?? {}
    if (req.capability_type === "endpoint") {
      const route = typeof req.credential_route === "string" ? req.credential_route : typeof req.route_id === "string" ? req.route_id : ""
      const method = typeof req.method === "string" ? req.method.toUpperCase() : ""
      const reqPath = typeof req.path === "string" ? req.path : ""
      const upstream = typeof req.upstream === "string" ? req.upstream : ""
      if (!route || !isValidCredentialName(route) || !method || !reqPath) return "deny"
      let mode = "deny"
      let decision = "deny"
      try {
        const policy = loadPolicy(input.root)
        const configured = policy.credentials[route]
        if (configured?.mode === "full") {
          mode = "full"
          decision = "allow_session"
        } else if (configured?.mode === "ask-write") {
          mode = "ask-write"
          const answer = await input.ask?.({ kind: "endpoint", root: input.root, route, method, path: reqPath, upstream, signal })
          decision = answer === "allow_once" ? "allow" : (answer ?? "deny")
        } else {
          mode = configured?.mode ?? "off"
        }
      } catch {}
      try {
        appendLog({ kind: "endpoint", root: input.root, route, method, path: reqPath, upstream, decision, mode })
      } catch {}
      return decision
    }
    if (req.capability_type === "command" || typeof req.command === "string") {
      const command = req.command
      const args = Array.isArray(req.args) && req.args.every((item: unknown) => typeof item === "string") ? (req.args as string[]) : []
      if (typeof command !== "string" || !isValidToolName(command)) return "deny"
      let mode = "deny"
      let decision = "deny"
      try {
        const policy = loadPolicy(input.root)
        const configured = policy.tools[command]
        if (configured === "allow") {
          mode = "allow"
          decision = "allow_session"
        } else if (configured === "ask") {
          mode = "ask"
          const answer = await input.ask?.({ kind: "command", root: input.root, command, args, signal })
          decision = answer === "allow_once" ? "allow" : (answer ?? "deny")
        } else {
          mode = "deny"
        }
      } catch {}
      try {
        appendLog({ kind: "command", root: input.root, command, args, decision, mode })
      } catch {}
      return decision
    }

    const { host, port } = req
    if (typeof host !== "string" || host === "" || typeof port !== "number") return "deny"
    let mode = "deny"
    let decision = "deny"
    try {
      const policy = loadPolicy(input.root)
      const refused = isConcreteHost(host) ? refusedBy(policy, host) : "invalid"
      if (refused) mode = refused
      else if (policy.allow.some((pattern) => matchHost(pattern, host))) {
        mode = "allow_list"
        decision = "allow_session"
      } else {
        mode = policy.unknown
        if (mode === "allow") decision = "allow_session"
        else if (mode === "ask") {
          const answer = await input.ask?.({ kind: "network", root: input.root, host, port, signal })
          decision = answer === "allow_once" ? "allow" : (answer ?? "deny")
        }
      }
    } catch {}
    try {
      appendLog({ kind: "network", root: input.root, host, port, decision, mode })
    } catch {}
    return decision
  }

  const server = http.createServer(async (req, res) => {
    let request: unknown
    try {
      request = JSON.parse(await readBody(req))
    } catch {}
    const gone = new AbortController()
    res.on("close", () => {
      if (!res.writableFinished) gone.abort()
    })
    const decision = await decide(request, gone.signal)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ decision }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socket, resolve)
  })
  fs.chmodSync(socket, 0o600)
  const { ino } = fs.statSync(socket)

  return {
    socket,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      try {
        if (fs.lstatSync(socket).ino === ino) fs.unlinkSync(socket)
      } catch {}
    },
  }
}

function updateOverrides(edit: (overrides: Overrides) => void, root?: string): void {
  const file = root ? projectOverridesFile(root) : overridesFile()
  const overrides = readPolicyFile(file)
  edit(overrides)
  validate(file, overrides)
  const text = JSON.stringify(overrides, null, 2) + "\n"
  if (Buffer.byteLength(text) > MAX_FILE) throw new CorralError(`${file} would be larger than ${MAX_FILE} bytes`)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/** Adds `items` to one list in the overrides and removes them from the other, unless `keepOther`. */
export function addEntries(list: "allow" | "deny", items: string[], keepOther = false, root?: string): void {
  const other = list === "allow" ? "deny" : "allow"
  const file = root ? projectOverridesFile(root) : overridesFile()
  updateOverrides((overrides) => {
    entries(file, list, items)
    overrides[list] = union(overrides[list], items)
    if (!keepOther && overrides[other]) overrides[other] = overrides[other].filter((item) => !items.includes(item))
  }, root)
}

export function forgetEntries(items: string[], root?: string): void {
  updateOverrides((overrides) => {
    for (const list of ["allow", "deny"] as const) if (overrides[list]) overrides[list] = overrides[list].filter((item) => !items.includes(item))
  }, root)
}

export function setOverride(key: "preset" | "unknown" | "localhost" | "execute" | "websearch", value: string | boolean | null, root?: string): void {
  updateOverrides((overrides) => {
    if (value === null) delete (overrides as Record<string, unknown>)[key]
    else (overrides as Record<string, unknown>)[key] = value
  }, root)
}

export function addDirEntries(list: "readDirs" | "writeDirs", dirs: string[], root?: string): void {
  const other = list === "readDirs" ? "writeDirs" : "readDirs"
  const normalized = dirs.map(normalizeExtraDir)
  updateOverrides((overrides) => {
    overrides[list] = union(overrides[list], normalized)
    if (overrides[other]) overrides[other] = overrides[other].filter((item) => !normalized.includes(item))
  }, root)
}

export function forgetDirEntries(dirs: string[], root?: string): void {
  const normalized = dirs.map((d) => {
    try {
      return normalizeExtraDir(d)
    } catch {
      return d
    }
  })
  updateOverrides((overrides) => {
    for (const list of ["readDirs", "writeDirs"] as const) {
      if (overrides[list]) overrides[list] = overrides[list].filter((item) => !normalized.includes(item) && !dirs.includes(item))
    }
  }, root)
}

export function setToolOverride(name: string, mode: ToolMode | null, root?: string): void {
  if (!isValidToolName(name)) throw new CorralError(`invalid tool name "${name}"`)
  if (mode !== null && !UNKNOWN.includes(mode)) throw new CorralError(`tool mode must be one of ${UNKNOWN.join(", ")}`)
  updateOverrides((overrides) => {
    const next = { ...(overrides.tools ?? {}) }
    if (mode === null) delete next[name]
    else next[name] = mode
    if (Object.keys(next).length) overrides.tools = next
    else delete overrides.tools
  }, root)
}

export function setMcpOverride(name: string, mode: McpMode | null, root?: string): void {
  if (!isValidMcpName(name)) throw new CorralError(`invalid MCP server name "${name}"`)
  if (mode !== null && !MCP_MODES.includes(mode)) throw new CorralError(`MCP mode must be one of ${MCP_MODES.join(", ")}`)
  updateOverrides((overrides) => {
    const next = { ...(overrides.mcp ?? {}) }
    if (mode === null) delete next[name]
    else next[name] = mode
    if (Object.keys(next).length) overrides.mcp = next
    else delete overrides.mcp
  }, root)
}

export function setCredentialOverride(name: string, policy: CredentialPolicy | null, root?: string): void {
  if (!isValidCredentialName(name)) throw new CorralError(`invalid credential name "${name}"`)
  updateOverrides((overrides) => {
    const next = { ...(overrides.credentials ?? {}) }
    if (policy === null) delete next[name]
    else next[name] = policy
    if (Object.keys(next).length) overrides.credentials = next
    else delete overrides.credentials
  }, root)
}

export function setCredentialMode(name: string, mode: CredentialMode | null, root?: string): void {
  if (!isValidCredentialName(name)) throw new CorralError(`invalid credential name "${name}"`)
  if (mode !== null && !(CREDENTIAL_MODES as readonly string[]).includes(mode)) {
    throw new CorralError(`credential mode must be one of ${CREDENTIAL_MODES.join(", ")}`)
  }
  updateOverrides((overrides) => {
    const next = { ...(overrides.credentials ?? {}) }
    if (mode === null) {
      delete next[name]
    } else {
      next[name] = { ...(next[name] ?? {}), mode }
    }
    if (Object.keys(next).length) overrides.credentials = next
    else delete overrides.credentials
  }, root)
}

export function addCredentialEndpoint(name: string, rule: string, root?: string): void {
  if (!isValidCredentialName(name)) throw new CorralError(`invalid credential name "${name}"`)
  if (!parseEndpointRule(rule)) throw new CorralError(`invalid endpoint rule "${rule}" (expected METHOD:/path/pattern)`)
  updateOverrides((overrides) => {
    const next = { ...(overrides.credentials ?? {}) }
    const current = next[name] ?? { mode: "read" as CredentialMode }
    next[name] = { ...current, allowEndpoints: union(current.allowEndpoints, [rule.trim()]) }
    overrides.credentials = next
  }, root)
}
