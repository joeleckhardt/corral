import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }
import {
  BUILTIN_CREDENTIAL_PRESETS,
  deleteKeychainSecret,
  hasKeychainSecret,
  setKeychainSecret,
} from "./credentials.ts"
import { runHelperServer } from "./helper.ts"
import {
  addCredentialEndpoint,
  addDirEntries,
  addEntries,
  configFile,
  forgetDirEntries,
  forgetEntries,
  loadPolicy,
  overridesFile,
  projectOverridesFile,
  readLog,
  setCredentialMode,
  setMcpOverride,
  setOverride,
  setToolOverride,
  type CredentialMode,
  type McpMode,
  type ToolMode,
} from "./network.ts"
import { runMcpWrap } from "./mcp-wrapper.ts"
import { cleanTempDirs, CorralError } from "./sandbox.ts"
import { runShellWrap } from "./shell-wrapper.ts"
import { runWebfetchWorker } from "./webfetch.ts"

const USAGE = `corral ${pkg.version}: run OpenCode's shell and file tools inside a nono sandbox

Usage:
  corral shell-wrap <shell args...>                   run a shell inside nono (CORRAL_ROOT selects the project)
  corral mcp-wrap [--] <cmd> <args...>                run an MCP server per policy (CORRAL_ROOT, CORRAL_MCP_NAME select project and server)
  corral helper --serve                               JSON-lines file helper (started by the plugin inside nono)
  corral policy [--project [dir]] show                the merged policy and its files (alias: corral net)
  corral policy [--project [dir]] allow|deny <host>.. add to host overrides (moves the entry out of the other list)
  corral policy [--project [dir]] forget <host>...    remove hosts from overrides
  corral policy [--project [dir]] unknown <allow|ask|deny|reset>
  corral policy [--project [dir]] localhost <on|off|reset>
  corral policy [--project [dir]] preset <name|none|reset>
  corral policy [--project [dir]] dir read|write <dir>...
  corral policy [--project [dir]] dir forget <dir>...
  corral policy [--project [dir]] tool <name> <allow|ask|deny|reset>
  corral policy [--project [dir]] execute <allow|ask|deny|reset>
  corral policy [--project [dir]] websearch <allow|ask|deny|reset>
  corral policy [--project [dir]] mcp <name> <sandbox|host|deny|reset>
  corral policy [--project [dir]] credential <name> <off|read|ask-write|full|reset>
  corral policy [--project [dir]] credential <name> allow <METHOD:/path>
  corral policy log [n]                               the last n access decisions (default 50)
  corral credential set <name>                        store a token in the macOS Keychain (reads from stdin or prompt)
  corral credential remove <name>                     delete a token from the macOS Keychain
  corral credential list                              list credential presets & configured services with Keychain status
  corral tmp clean [--project [dir]] [--all]          remove stale files from corral's per-project $TMPDIRs (--all removes all)
  corral version
`

const POLICY_SUBCOMMANDS = new Set([
  "show",
  "allow",
  "deny",
  "forget",
  "unknown",
  "preset",
  "localhost",
  "dir",
  "tool",
  "execute",
  "websearch",
  "mcp",
  "credential",
  "log",
])

function parseProjectFlag(argv: string[], stopWords: Set<string>): { project?: string; rest: string[] } {
  if (argv[0] !== "--project" && argv[0] !== "-p") return { rest: argv }
  const next = argv[1]
  const base = process.env.CORRAL_CWD || process.cwd()
  if (!next || next.startsWith("-") || stopWords.has(next)) {
    return { project: path.resolve(base), rest: argv.slice(1) }
  }
  return { project: path.resolve(base, next), rest: argv.slice(2) }
}

function policy(rawArgs: string[], cmd: string): void {
  const { project, rest } = parseProjectFlag(rawArgs, POLICY_SUBCOMMANDS)
  const [sub, ...args] = rest
  const need = () => {
    if (!args.length) throw new CorralError(`${cmd} ${sub} needs an argument`)
  }
  switch (sub) {
    case "show":
      console.log(
        JSON.stringify(
          {
            config: configFile(),
            overrides: overridesFile(),
            ...(project ? { project, projectOverrides: projectOverridesFile(project) } : {}),
            policy: loadPolicy(project),
          },
          null,
          2,
        ),
      )
      return
    case "allow":
    case "deny":
      need()
      return addEntries(sub, args, false, project)
    case "forget":
      need()
      return forgetEntries(args, project)
    case "unknown":
    case "preset":
      need()
      return setOverride(sub, args[0] === "reset" ? null : args[0]!, project)
    case "localhost":
      if (args[0] === "reset") return setOverride("localhost", null, project)
      if (args[0] !== "on" && args[0] !== "off") throw new CorralError(`${cmd} localhost needs on, off or reset`)
      return setOverride("localhost", args[0] === "on", project)
    case "dir": {
      const [action, ...dirs] = args
      if (!dirs.length) throw new CorralError(`${cmd} dir needs read|write|forget and at least one directory`)
      if (action === "read") return addDirEntries("readDirs", dirs, project)
      if (action === "write") return addDirEntries("writeDirs", dirs, project)
      if (action === "forget") return forgetDirEntries(dirs, project)
      throw new CorralError(`unknown ${cmd} dir action ${action ?? ""}`)
    }
    case "tool": {
      const [name, mode] = args
      if (!name || !mode) throw new CorralError(`${cmd} tool needs <name> <allow|ask|deny|reset>`)
      return setToolOverride(name, mode === "reset" ? null : (mode as ToolMode), project)
    }
    case "execute":
    case "websearch":
      if (!args[0]) throw new CorralError(`${cmd} ${sub} needs <allow|ask|deny|reset>`)
      return setOverride(sub, args[0] === "reset" ? null : args[0], project)
    case "mcp": {
      const [name, mode] = args
      if (!name || !mode) throw new CorralError(`${cmd} mcp needs <name> <sandbox|host|deny|reset>`)
      return setMcpOverride(name, mode === "reset" ? null : (mode as McpMode), project)
    }
    case "credential": {
      const [name, action, rule] = args
      if (!name || !action) throw new CorralError(`${cmd} credential needs <name> <off|read|ask-write|full|reset> or <name> allow <METHOD:/path>`)
      if (action === "allow") {
        if (!rule) throw new CorralError(`${cmd} credential ${name} allow needs <METHOD:/path>`)
        return addCredentialEndpoint(name, rule, project)
      }
      return setCredentialMode(name, action === "reset" ? null : (action as CredentialMode), project)
    }
    case "log": {
      const count = Number(args[0] ?? 50)
      if (!Number.isInteger(count) || count < 1) throw new CorralError(`${cmd} log needs a positive count`)
      for (const line of readLog(count)) {
        const e = JSON.parse(line)
        const target =
          e.kind === "endpoint"
            ? `${e.method ?? ""} ${e.route ?? ""}${e.path ?? ""}`.trim()
            : e.kind === "tool"
              ? `${e.command}${e.args?.length ? " " + e.args.join(" ") : ""}`
              : e.kind === "command"
                ? `${e.command}${e.args?.length > 1 ? " " + e.args.slice(1).join(" ") : ""}`
                : `${e.host}:${e.port}`
        console.log(`${e.time} ${e.decision} ${target} ${e.root}`)
      }
      return
    }
    default:
      throw new CorralError(`unknown ${cmd} command ${sub ?? ""}`)
  }
}

function readSecretFromStdin(name: string): string {
  if (!process.stdin.isTTY) {
    return fs.readFileSync(0, "utf8").replace(/\r?\n$/, "")
  }
  process.stderr.write(`Token for ${name}: `)
  const stty = spawnSync("/bin/stty", ["-echo"], { stdio: "inherit" })
  try {
    const buf = Buffer.alloc(4096)
    const n = fs.readSync(0, buf, 0, buf.length, null)
    process.stderr.write("\n")
    return buf.subarray(0, n).toString("utf8").replace(/\r?\n$/, "")
  } finally {
    if (stty.status === 0) spawnSync("/bin/stty", ["echo"], { stdio: "inherit" })
  }
}

function credential(rawArgs: string[]): void {
  const [sub, name] = rawArgs
  switch (sub) {
    case "set": {
      if (!name) throw new CorralError("credential set needs <name>")
      const token = readSecretFromStdin(name)
      setKeychainSecret(name, token)
      console.log(`stored token for ${name} in macOS Keychain`)
      return
    }
    case "remove": {
      if (!name) throw new CorralError("credential remove needs <name>")
      const removed = deleteKeychainSecret(name)
      console.log(removed ? `removed token for ${name} from macOS Keychain` : `no token stored for ${name}`)
      return
    }
    case "list": {
      const current = loadPolicy()
      const names = [...new Set([...BUILTIN_CREDENTIAL_PRESETS.map((p) => p.name), ...Object.keys(current.credentials)])]
      for (const item of names) {
        const mode = current.credentials[item]?.mode ?? "off"
        const stored = hasKeychainSecret(item) ? "keychain:yes" : "keychain:no"
        console.log(`${item}\t${mode}\t${stored}`)
      }
      return
    }
    default:
      throw new CorralError(`unknown credential command ${sub ?? ""}`)
  }
}

function tmp(rawArgs: string[]): void {
  const [sub, ...args] = rawArgs
  if (sub !== "clean") throw new CorralError(`unknown tmp command ${sub ?? ""}`)
  let project: string | undefined
  let all = false
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === "--all") {
      all = true
      i++
    } else if (arg === "--project" || arg === "-p") {
      const parsed = parseProjectFlag(args.slice(i), new Set())
      project = parsed.project
      i = args.length - parsed.rest.length
    } else {
      throw new CorralError(`unknown tmp clean option ${arg}`)
    }
  }
  const { removed } = cleanTempDirs({ root: project, ...(all ? { maxAgeMs: 0 } : {}) })
  console.log(`removed ${removed} ${removed === 1 ? "entry" : "entries"}`)
}

const [command, ...rest] = process.argv.slice(2)

const runCli = (fn: () => void) => {
  try {
    fn()
  } catch (error) {
    if (!(error instanceof CorralError)) throw error
    process.stderr.write(`corral: ${error.message}\n`)
    process.exit(1)
  }
}

switch (command) {
  case "shell-wrap":
    runShellWrap(rest)
    break
  case "mcp-wrap":
    runMcpWrap(rest)
    break
  case "helper":
    if (rest[0] !== "--serve") {
      process.stderr.write("corral: helper requires --serve\n")
      process.exit(1)
    }
    runHelperServer()
    break
  case "webfetch":
    await runWebfetchWorker()
    break
  case "policy":
  case "net":
    runCli(() => policy(rest, command))
    break
  case "credential":
    runCli(() => credential(rest))
    break
  case "tmp":
    runCli(() => tmp(rest))
    break
  case "version":
  case "--version":
    console.log(pkg.version)
    break
  case undefined:
  case "--help":
  case "-h":
    process.stdout.write(USAGE)
    break
  default:
    process.stderr.write(`corral: unknown command ${command}\n\n${USAGE}`)
    process.exit(1)
}
