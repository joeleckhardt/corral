import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import { isIP } from "node:net"
import path from "node:path"
import { isConcreteHost } from "./host.ts"
import { CorralError } from "./sandbox.ts"
import { configDir, POLICY_NAME, stateDir } from "./xdg.ts"

const PRESETS = ["none", "minimal", "developer", "claude-code", "codex", "opencode", "enterprise"]
const UNKNOWN = ["allow", "ask", "deny"]
const MAX_FILE = 64 * 1024
const MAX_SOCKET_PATH = 103
const TIMEOUT_SECS = 120
const LOOPBACK = ["localhost", "*.localhost", "127.0.0.1", "::1", "0.0.0.0"]

export interface Policy {
  preset: string
  allow: string[]
  deny: string[]
  unknown: "allow" | "ask" | "deny"
  localhost: boolean
}

export type Overrides = Partial<Policy>

export const configFile = () => path.join(configDir(), POLICY_NAME)
export const overridesFile = () => path.join(stateDir(), POLICY_NAME)
export const logFile = () => path.join(stateDir(), "network-log.jsonl")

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

/** Throws a CorralError naming `file` for anything that is not a valid policy file. */
function validate(file: string, value: unknown): Overrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CorralError(`${file}: expected a JSON object`)
  const raw = value as Record<string, unknown>
  const result: Overrides = {}
  for (const key of Object.keys(raw)) {
    if (!["preset", "allow", "deny", "unknown", "localhost"].includes(key)) throw new CorralError(`${file}: unknown key "${key}"`)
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
  }
}

/** The `network` section of a nono profile. Without an approval socket, unknown hosts are denied unless the policy allows them. */
export function nonoNetwork(policy: Policy, socket?: string): Record<string, unknown> {
  const allow = policy.unknown === "allow" && !socket ? [...policy.allow, "*"] : policy.allow
  if (!socket && policy.preset === "none" && !allow.length) {
    // A deny list alone starts a proxy without a domain filter, and open_port alone starts none, so block explicitly.
    return policy.localhost ? { block: true, open_port: [0] } : { block: true }
  }
  const deny = policy.localhost ? policy.deny : union(policy.deny, LOOPBACK)
  const network: Record<string, unknown> = {}
  if (policy.preset !== "none") network.network_profile = policy.preset
  if (allow.length) network.allow_domain = allow
  if (deny.length) network.deny_domain = deny
  if (policy.localhost) network.open_port = [0]
  if (socket) {
    network.approval_backends = { corral: { type: "webhook", url: `unix://${socket}`, timeout_secs: TIMEOUT_SECS } }
    network.approval_defaults = { backend: "corral" }
  }
  return network
}

export type AskResult = "allow_once" | "allow_session" | "deny" | undefined
export interface AskRequest {
  root: string
  host: string
  port: number
  /** Aborts when nono stopped waiting for the answer. */
  signal?: AbortSignal
}

export interface ApprovalServer {
  socket: string
  close(): Promise<void>
}

export function appendLog(entry: { root: string; host: string; port: number; decision: string; mode: string }): void {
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
    const { host, port } = request?.request ?? {}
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
          const answer = await input.ask?.({ root: input.root, host, port, signal })
          decision = answer === "allow_once" ? "allow" : (answer ?? "deny")
        }
      }
    } catch {}
    try {
      appendLog({ root: input.root, host, port, decision, mode })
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

export function setOverride(key: "preset" | "unknown" | "localhost", value: string | boolean | null, root?: string): void {
  updateOverrides((overrides) => {
    if (value === null) delete (overrides as Record<string, unknown>)[key]
    else (overrides as Record<string, unknown>)[key] = value
  }, root)
}
