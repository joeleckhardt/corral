import { spawnSync } from "node:child_process"
import { CorralError, which } from "./sandbox.ts"

export const KEYCHAIN_SERVICE = "corral"

export type CredentialMode = "off" | "read" | "ask-write" | "full"
export const CREDENTIAL_MODES = ["off", "read", "ask-write", "full"] as const

export type CredentialSource =
  | { type: "keychain" }
  | { type: "op"; ref: string }
  | { type: "command"; command: string[] }
  | { type: "env"; name: string }

export interface CredentialPolicy {
  mode: CredentialMode
  source?: CredentialSource
  upstream?: string
  envVar?: string
  header?: string
  format?: string
  phantomFormat?: string
  allowEndpoints?: string[]
}

export interface CredentialPreset {
  name: string
  label: string
  description: string
  upstream: string
  envVar: string
  header?: string
  format?: string
  phantomFormat?: string
  /** Optional host command that prints the token on stdout (used lazily by nono's credential_capture when available). */
  captureCommand?: readonly string[]
}

export const BUILTIN_CREDENTIAL_PRESETS: readonly CredentialPreset[] = [
  {
    name: "github",
    label: "GitHub",
    description: "GitHub REST/GraphQL API (api.github.com)",
    upstream: "https://api.github.com",
    envVar: "GITHUB_TOKEN",
    header: "Authorization",
    format: "Bearer {}",
    phantomFormat: "ghp_{}",
    captureCommand: ["gh", "auth", "token"],
  },
  {
    name: "gitlab",
    label: "GitLab",
    description: "GitLab API (gitlab.com/api/v4)",
    upstream: "https://gitlab.com/api/v4",
    envVar: "GITLAB_TOKEN",
    header: "PRIVATE-TOKEN",
    format: "{}",
  },
]

const CREDENTIAL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/
const PHANTOM_FORMAT = /^[A-Za-z0-9._~-]+\{\}[A-Za-z0-9._~-]*$/
const ENDPOINT_RULE = /^(\*|GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE):(\/[^\s]*)$/

export function isValidCredentialName(name: string): boolean {
  return CREDENTIAL_NAME.test(name)
}

export function isValidEnvVarName(name: string): boolean {
  return ENV_VAR_NAME.test(name)
}

export function isValidHeaderName(name: string): boolean {
  return HEADER_NAME.test(name)
}

export function isValidPhantomFormat(format: string): boolean {
  return format.length <= 66 && PHANTOM_FORMAT.test(format)
}

export function isValidUpstream(raw: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
  if (parsed.protocol === "https:") return true
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase()
    return host === "localhost" || host === "127.0.0.1" || host === "::1"
  }
  return false
}

export function parseEndpointRule(raw: string): { method: string; path: string } | null {
  const match = ENDPOINT_RULE.exec(raw.trim())
  if (!match) return null
  return { method: match[1]!, path: match[2]! }
}

export function credentialPreset(name: string): CredentialPreset | undefined {
  return BUILTIN_CREDENTIAL_PRESETS.find((p) => p.name === name)
}

export function defaultCredentialSource(preset?: CredentialPreset): CredentialSource {
  if (preset?.captureCommand?.length && which(preset.captureCommand[0]!)) {
    return { type: "command", command: [...preset.captureCommand] }
  }
  return { type: "keychain" }
}

/** Returns true if a secret for `name` is stored in the macOS Keychain under service `corral`. Never returns the secret value. */
export function hasKeychainSecret(name: string): boolean {
  if (!isValidCredentialName(name)) return false
  const res = spawnSync("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name], {
    stdio: "ignore",
  })
  return res.status === 0
}

/** Stores or updates a secret in the macOS Keychain under service `corral`. */
export function setKeychainSecret(name: string, secret: string): void {
  if (!isValidCredentialName(name)) throw new CorralError(`invalid credential name "${name}"`)
  const value = secret.replace(/\r?\n$/, "")
  if (!value) throw new CorralError("credential token must not be empty")
  if (Buffer.byteLength(value) > 4096) throw new CorralError("credential token is too large")
  const res = spawnSync(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", name, "-w", value],
    { encoding: "utf8" },
  )
  if (res.status !== 0) {
    throw new CorralError(`could not save credential "${name}" in macOS Keychain: ${(res.stderr || res.error?.message || "unknown error").trim()}`)
  }
}

/** Removes a secret from the macOS Keychain. Returns true if an entry was removed, false if it was absent. */
export function deleteKeychainSecret(name: string): boolean {
  if (!isValidCredentialName(name)) throw new CorralError(`invalid credential name "${name}"`)
  const res = spawnSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name], {
    encoding: "utf8",
  })
  if (res.status === 0) return true
  if (res.stderr?.includes("could not be found")) return false
  throw new CorralError(`could not delete credential "${name}" from macOS Keychain: ${(res.stderr || res.error?.message || "unknown error").trim()}`)
}

export interface ResolvedCredential {
  name: string
  mode: CredentialMode
  source: CredentialSource
  upstream: string
  envVar: string
  header: string
  format?: string
  phantomFormat?: string
  allowEndpoints: Array<{ method: string; path: string }>
}

/** Resolves a configured credential policy against any built-in preset; returns undefined when mode is `off` or required fields are missing. */
export function resolveCredential(name: string, policy: CredentialPolicy): ResolvedCredential | undefined {
  if (policy.mode === "off") return undefined
  const preset = credentialPreset(name)
  const upstream = policy.upstream ?? preset?.upstream
  const envVar = policy.envVar ?? preset?.envVar
  if (!upstream || !envVar) return undefined
  const header = policy.header ?? preset?.header ?? "Authorization"
  const format = policy.format ?? preset?.format
  const phantomFormat = policy.phantomFormat ?? preset?.phantomFormat
  const source = policy.source ?? defaultCredentialSource(preset)
  const allowEndpoints = (policy.allowEndpoints ?? [])
    .map(parseEndpointRule)
    .filter((rule): rule is { method: string; path: string } => rule !== null)
  return { name, mode: policy.mode, source, upstream, envVar, header, format, phantomFormat, allowEndpoints }
}

/**
 * Builds nono's `network.credentials`, `network.custom_credentials`, and top-level `credential_capture`
 * entries from the active credentials in policy. Also returns host env var names that must stay visible
 * to `nono` itself (for `env://` sources) without leaking into the sandboxed child.
 */
export function buildNonoCredentials(
  credentials: Record<string, CredentialPolicy> | undefined,
  approvalSocket?: string,
): {
  credentialNames: string[]
  customCredentials: Record<string, unknown>
  credentialCapture: Record<string, unknown>
  needsApprovalBackend: boolean
  hostEnvVars: string[]
} {
  const credentialNames: string[] = []
  const customCredentials: Record<string, unknown> = {}
  const credentialCapture: Record<string, unknown> = {}
  const hostEnvVars: string[] = []
  let needsApprovalBackend = false

  for (const [name, policy] of Object.entries(credentials ?? {})) {
    const resolved = resolveCredential(name, policy)
    if (!resolved) continue
    let credentialKey: string
    if (resolved.source.type === "keychain") {
      credentialKey = `keyring://${KEYCHAIN_SERVICE}/${name}`
    } else if (resolved.source.type === "op") {
      credentialKey = resolved.source.ref
    } else if (resolved.source.type === "env") {
      credentialKey = `env://${resolved.source.name}`
      hostEnvVars.push(resolved.source.name)
    } else {
      const [bin, ...args] = resolved.source.command
      if (!bin) continue
      const executable = bin.includes("/") ? bin : which(bin)
      if (!executable) continue
      credentialKey = `cmd://${name}`
      credentialCapture[name] = { command: [executable, ...args] }
    }

    const def: Record<string, unknown> = {
      upstream: resolved.upstream,
      credential_key: credentialKey,
      env_var: resolved.envVar,
      inject_header: resolved.header,
    }
    if (resolved.format !== undefined) def.credential_format = resolved.format
    if (resolved.phantomFormat !== undefined) def.phantom_format = resolved.phantomFormat

    if (resolved.mode === "read" || resolved.mode === "ask-write") {
      const allow = [
        { method: "GET", path: "/**" },
        { method: "HEAD", path: "/**" },
        { method: "OPTIONS", path: "/**" },
        ...resolved.allowEndpoints,
      ]
      if (resolved.mode === "ask-write" && approvalSocket) {
        needsApprovalBackend = true
        def.endpoint_policy = { default: { decision: "approve" }, allow }
      } else {
        def.endpoint_policy = { default: { decision: "deny" }, allow }
      }
    } else if (resolved.allowEndpoints.length > 0) {
      def.endpoint_policy = { default: { decision: "deny" }, allow: resolved.allowEndpoints }
    }

    credentialNames.push(name)
    customCredentials[name] = def
  }

  return { credentialNames, customCredentials, credentialCapture, needsApprovalBackend, hostEnvVars }
}
