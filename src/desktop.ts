import { randomBytes } from "node:crypto"
import {
  BUILTIN_CREDENTIAL_PRESETS,
  deleteKeychainSecret,
  hasKeychainSecret,
  isValidCredentialName,
  setKeychainSecret,
} from "./credentials.ts"
import {
  addCredentialEndpoint,
  addDirEntries,
  addEntries,
  configFile,
  forgetDirEntries,
  forgetEntries,
  isConcreteHost,
  isValidToolName,
  loadPolicy,
  overridesFile,
  projectOverridesFile,
  readConfig,
  readLog,
  readOverrides,
  readProjectOverrides,
  refusedBy,
  setCredentialMode,
  setCredentialOverride,
  setMcpOverride,
  setOverride,
  setToolOverride,
  type AskRequest,
  type AskResult,
  type CredentialPolicy,
  type McpMode,
  type ToolMode,
} from "./network.ts"
import { BUILTIN_TOOL_PRESETS, CorralError, describeSandboxPaths, which } from "./sandbox.ts"
import { DECISIONS, type AskEvent, type Decision, type LogEntry, type McpServerInfo, type PolicyResult, type PolicyScope } from "./rpc.ts"

export const ASK_TIMEOUT_MS = 60_000
const MAX_LOG = 500

type Emit = (name: "ask" | "settled", data: Record<string, unknown>) => Promise<void>

interface Pending {
  kind: "network" | "command" | "tool" | "endpoint"
  root: string
  host?: string
  command?: string
  route?: string
  method?: string
  path?: string
  upstream?: string
  expires: number
  settle(result: AskResult): void
}

/** Turns approval requests into `ask` events and waits for an `answer` (or the timeout, which denies). One instance per plugin location. */
export function createAsks(emit: Emit, timeoutMs = ASK_TIMEOUT_MS) {
  const pending = new Map<string, Pending>()
  let closed = false

  const ask = ({ kind, root, host, port, command, args, route, method, path: reqPath, upstream, signal }: AskRequest) =>
    new Promise<AskResult>((resolve) => {
      if (closed || signal?.aborted) return resolve(undefined)
      const id = randomBytes(8).toString("hex")
      const entry: Pending = {
        kind,
        root,
        host,
        command,
        route,
        method,
        path: reqPath,
        upstream,
        expires: Date.now() + timeoutMs,
        settle: (result) => {
          if (!pending.delete(id)) return
          clearTimeout(timer)
          resolve(result)
          emit("settled", { id, decision: result ?? "deny" }).catch(() => {})
        },
      }
      const timer = setTimeout(() => entry.settle(undefined), timeoutMs)
      pending.set(id, entry)
      signal?.addEventListener("abort", () => entry.settle(undefined), { once: true })
      const event: AskEvent = {
        id,
        kind,
        root,
        ...(host !== undefined ? { host } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(route !== undefined ? { route } : {}),
        ...(method !== undefined ? { method } : {}),
        ...(reqPath !== undefined ? { path: reqPath } : {}),
        ...(upstream !== undefined ? { upstream } : {}),
        expires: entry.expires,
      }
      emit("ask", { ...event }).catch(() => entry.settle(undefined))
    })

  /** False when the id is unknown, already answered or expired. Throws a CorralError when the decision cannot be applied; the ask is then denied. */
  const answer = (id: string, decision: Decision): boolean => {
    const entry = pending.get(id)
    if (!entry) return false
    if (Date.now() > entry.expires) {
      entry.settle(undefined)
      return false
    }
    const remembers = decision === "always_allow" || decision === "always_deny" || decision === "allow_project" || decision === "deny_project"
    const isDeny = decision === "deny" || decision === "deny_project" || decision === "always_deny"
    try {
      if (entry.kind === "endpoint") {
        const route = entry.route ?? ""
        if (!isValidCredentialName(route)) throw new CorralError("invalid credential route")
        const current = loadPolicy(entry.root).credentials[route]
        if (!isDeny && (!current || current.mode === "off" || current.mode === "read")) {
          throw new CorralError(`credential "${route}" does not allow writes under the current policy`)
        }
        const rule = entry.method && entry.path ? `${entry.method}:${entry.path}` : undefined
        if (decision === "allow_project" && rule) addCredentialEndpoint(route, rule, entry.root)
        if (decision === "always_allow" && rule) addCredentialEndpoint(route, rule)
        if (decision === "deny_project") setCredentialMode(route, "read", entry.root)
        if (decision === "always_deny") setCredentialMode(route, "read")
      } else if (entry.kind === "tool") {
        const cmd = entry.command
        if (cmd !== "execute" && cmd !== "websearch") throw new CorralError("invalid tool")
        if (!isDeny && loadPolicy(entry.root)[cmd] === "deny") throw new CorralError(`${cmd} is denied by the current policy`)
        if (decision === "allow_project") setOverride(cmd, "allow", entry.root)
        if (decision === "deny_project") setOverride(cmd, "deny", entry.root)
        if (decision === "always_allow") setOverride(cmd, "allow")
        if (decision === "always_deny") setOverride(cmd, "deny")
      } else if (entry.kind === "command") {
        const cmd = entry.command ?? ""
        if (remembers && !isValidToolName(cmd)) throw new CorralError("invalid tool name")
        if (!isDeny && loadPolicy(entry.root).tools[cmd] === "deny") throw new CorralError(`${cmd} is denied by the current policy`)
        if (decision === "allow_project") setToolOverride(cmd, "allow", entry.root)
        if (decision === "deny_project") setToolOverride(cmd, "deny", entry.root)
        if (decision === "always_allow") setToolOverride(cmd, "allow")
        if (decision === "always_deny") setToolOverride(cmd, "deny")
      } else {
        const host = entry.host ?? ""
        if (remembers && !isConcreteHost(host)) throw new CorralError("only a single host can be remembered")
        // A newer deny rule or a turned-off localhost wins over an approval that was waiting for the user.
        if (!isDeny && refusedBy(loadPolicy(entry.root), host)) throw new CorralError(`${host} is denied by the current policy`)
        if (decision === "allow_project") addEntries("allow", [host], true, entry.root)
        if (decision === "deny_project") addEntries("deny", [host], false, entry.root)
        if (decision === "always_allow") addEntries("allow", [host], true)
        if (decision === "always_deny") addEntries("deny", [host])
      }
    } catch (error) {
      entry.settle(undefined)
      throw error
    }
    const resolved: AskResult =
      decision === "always_allow" || decision === "allow_project"
        ? "allow_session"
        : isDeny
          ? "deny"
          : decision
    entry.settle(resolved)
    return true
  }

  /** Denies what is still pending and everything asked afterwards. */
  const close = () => {
    closed = true
    for (const entry of [...pending.values()]) entry.settle(undefined)
  }
  return { ask, answer, close }
}

const snapshot = (root?: string, mcpServers: McpServerInfo[] = []): PolicyResult => {
  const merged = loadPolicy(root)
  const allCredentialNames = [...new Set([...BUILTIN_CREDENTIAL_PRESETS.map((p) => p.name), ...Object.keys(merged.credentials)])]
  const credentialKeychain: Record<string, boolean> = {}
  for (const name of allCredentialNames) credentialKeychain[name] = hasKeychainSecret(name)
  return {
    ...(root ? { root, projectOverridesFile: projectOverridesFile(root) } : {}),
    configFile: configFile(),
    overridesFile: overridesFile(),
    config: readConfig(),
    overrides: readOverrides(),
    projectOverrides: root ? readProjectOverrides(root) : {},
    merged,
    toolPresets: BUILTIN_TOOL_PRESETS.map((preset) => ({
      name: preset.name,
      description: preset.description,
      installed: Boolean(which(preset.name)),
    })),
    credentialPresets: BUILTIN_CREDENTIAL_PRESETS.map((preset) => ({
      name: preset.name,
      label: preset.label,
      description: preset.description,
      upstream: preset.upstream,
      envVar: preset.envVar,
      header: preset.header ?? "Authorization",
      ...(preset.format !== undefined ? { format: preset.format } : {}),
      ...(preset.phantomFormat !== undefined ? { phantomFormat: preset.phantomFormat } : {}),
      captureAvailable: Boolean(preset.captureCommand?.length && which(preset.captureCommand[0]!)),
      ...(preset.captureCommand ? { captureCommand: [...preset.captureCommand] } : {}),
      keychainStored: Boolean(credentialKeychain[preset.name]),
    })),
    credentialKeychain,
    sandboxPaths: describeSandboxPaths({ root, readDirs: merged.readDirs, writeDirs: merged.writeDirs }),
    mcpServers,
  }
}

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CorralError("expected an object")
  return value as Record<string, unknown>
}

const hostList = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new CorralError("expected a list of hosts")
  return value
}

const SCALARS = ["preset", "unknown", "localhost", "execute", "websearch"] as const

export interface McpHooks {
  /** The MCP servers the plugin last saw in OpenCode's config. */
  servers?: () => McpServerInfo[]
  /** Called after a change that affects how MCP servers are started, so they can be restarted under the new policy. */
  changed?: () => void
}

function update(input: unknown, defaultRoot?: string, mcp: McpHooks = {}) {
  const patch = record(input)
  for (const key of Object.keys(patch)) {
    if (!["scope", "root", ...SCALARS, "add", "forget", "addDir", "forgetDir", "setTool", "setMcp", "setCredential"].includes(key)) {
      throw new CorralError(`unknown key "${key}"`)
    }
  }
  const scope = (patch.scope ?? "global") as PolicyScope
  if (scope !== "global" && scope !== "project") throw new CorralError(`"scope" must be global or project`)
  if (patch.root !== undefined && (typeof patch.root !== "string" || !patch.root.startsWith("/"))) {
    throw new CorralError(`"root" must be an absolute path`)
  }
  const effectiveRoot = (patch.root as string | undefined) ?? defaultRoot
  if (scope === "project" && !effectiveRoot) throw new CorralError("project scope requires a project root")
  const targetRoot = scope === "project" ? effectiveRoot : undefined

  for (const key of SCALARS) if (patch[key] !== undefined) setOverride(key, patch[key] as string | boolean | null, targetRoot)
  if (patch.add !== undefined) {
    const { list, hosts } = record(patch.add)
    if (list !== "allow" && list !== "deny") throw new CorralError(`"add.list" must be allow or deny`)
    addEntries(list, hostList(hosts), false, targetRoot)
  }
  if (patch.forget !== undefined) forgetEntries(hostList(patch.forget), targetRoot)
  if (patch.addDir !== undefined) {
    const { access, dirs } = record(patch.addDir)
    if (access !== "read" && access !== "write") throw new CorralError(`"addDir.access" must be read or write`)
    addDirEntries(access === "read" ? "readDirs" : "writeDirs", hostList(dirs), targetRoot)
  }
  if (patch.forgetDir !== undefined) forgetDirEntries(hostList(patch.forgetDir), targetRoot)
  if (patch.setTool !== undefined) {
    const { name, mode } = record(patch.setTool)
    if (typeof name !== "string") throw new CorralError(`"setTool.name" must be a string`)
    if (mode !== null && mode !== "allow" && mode !== "ask" && mode !== "deny") {
      throw new CorralError(`"setTool.mode" must be allow, ask, deny or null`)
    }
    setToolOverride(name, mode as ToolMode | null, targetRoot)
  }
  if (patch.setMcp !== undefined) {
    const { name, mode } = record(patch.setMcp)
    if (typeof name !== "string") throw new CorralError(`"setMcp.name" must be a string`)
    if (mode !== null && mode !== "sandbox" && mode !== "host" && mode !== "deny") {
      throw new CorralError(`"setMcp.mode" must be sandbox, host, deny or null`)
    }
    setMcpOverride(name, mode as McpMode | null, targetRoot)
  }
  if (patch.setCredential !== undefined) {
    const { name, policy } = record(patch.setCredential)
    if (typeof name !== "string") throw new CorralError(`"setCredential.name" must be a string`)
    if (policy !== null && (typeof policy !== "object" || Array.isArray(policy))) {
      throw new CorralError(`"setCredential.policy" must be a credential policy object or null`)
    }
    setCredentialOverride(name, policy as CredentialPolicy | null, targetRoot)
  }
  const addsDeny = patch.add !== undefined && record(patch.add).list === "deny"
  if (addsDeny || ["setMcp", "setCredential", "forget", "localhost"].some((key) => patch[key] !== undefined)) mcp.changed?.()
  return snapshot(effectiveRoot, mcp.servers?.())
}

function log(input: unknown) {
  const count = record(input).count
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_LOG) throw new CorralError(`count must be an integer from 1 to ${MAX_LOG}`)
  const entries: LogEntry[] = []
  for (const line of readLog(count)) {
    try {
      entries.push(JSON.parse(line))
    } catch {}
  }
  return { entries }
}

type Fail<E> = { error(type: "invalid", message: string, data: Record<string, never>): E }

/** A CorralError becomes the declared `invalid` error, so the caller sees its message. */
const guarded =
  <E,>(run: (input: unknown) => object) =>
  async (input: unknown, context: Fail<E>): Promise<Record<string, unknown> | E> => {
    try {
      return run(input) as Record<string, unknown>
    } catch (error) {
      if (error instanceof CorralError) return context.error("invalid", error.message, {})
      throw error
    }
  }

export const createHandlers = (asks: Pick<ReturnType<typeof createAsks>, "answer">, root?: string, mcp: McpHooks = {}) => ({
  policy: guarded((input) => {
    const requested = input === undefined ? {} : record(input)
    const target = typeof requested.root === "string" && requested.root.startsWith("/") ? requested.root : root
    return snapshot(target, mcp.servers?.())
  }),
  update: guarded((input) => update(input, root, mcp)),
  log: guarded(log),
  answer: guarded((input) => {
    const { id, decision } = record(input)
    if (typeof id !== "string" || !DECISIONS.includes(decision as Decision)) throw new CorralError("answer needs an id and a decision")
    return { ok: asks.answer(id, decision as Decision) }
  }),
  setCredentialSecret: guarded((input) => {
    const { name, secret } = record(input)
    if (typeof name !== "string" || typeof secret !== "string") throw new CorralError("setCredentialSecret needs name and secret")
    setKeychainSecret(name, secret)
    return { ok: true, stored: true }
  }),
  deleteCredentialSecret: guarded((input) => {
    const { name } = record(input)
    if (typeof name !== "string") throw new CorralError("deleteCredentialSecret needs name")
    return { ok: true, removed: deleteKeychainSecret(name) }
  }),
})
