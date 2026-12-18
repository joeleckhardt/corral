import path from "node:path"
import pkg from "../package.json" with { type: "json" }
import { runHelperServer } from "./helper.ts"
import {
  addDirEntries,
  addEntries,
  configFile,
  forgetDirEntries,
  forgetEntries,
  loadPolicy,
  overridesFile,
  projectOverridesFile,
  readLog,
  setMcpOverride,
  setOverride,
  setToolOverride,
  type McpMode,
  type ToolMode,
} from "./network.ts"
import { runMcpWrap } from "./mcp-wrapper.ts"
import { CorralError } from "./sandbox.ts"
import { runShellWrap } from "./shell-wrapper.ts"
import { runWebfetchWorker } from "./webfetch.ts"

const USAGE = `corral ${pkg.version}: run OpenCode's shell and file tools inside a nono sandbox

Usage:
  corral shell-wrap <shell args...>                run a shell inside nono (CORRAL_ROOT selects the project)
  corral mcp-wrap [--] <cmd> <args...>             run an MCP server per policy (CORRAL_ROOT, CORRAL_MCP_NAME select project and server)
  corral helper --serve                            JSON-lines file helper (started by the plugin inside nono)
  corral net [--project [dir]] show                the merged policy and its files
  corral net [--project [dir]] allow|deny <host>.. add to host overrides (moves the entry out of the other list)
  corral net [--project [dir]] forget <host>...    remove hosts from overrides
  corral net [--project [dir]] unknown <allow|ask|deny|reset>
  corral net [--project [dir]] localhost <on|off|reset>
  corral net [--project [dir]] preset <name|none|reset>
  corral net [--project [dir]] dir read|write <dir>...
  corral net [--project [dir]] dir forget <dir>...
  corral net [--project [dir]] tool <name> <allow|ask|deny|reset>
  corral net [--project [dir]] execute <allow|ask|deny|reset>
  corral net [--project [dir]] websearch <allow|ask|deny|reset>
  corral net [--project [dir]] mcp <name> <sandbox|host|deny|reset>
  corral net log [n]                               the last n access decisions (default 50)
  corral version
`

function parseProjectFlag(argv: string[]): { project?: string; rest: string[] } {
  if (argv[0] !== "--project" && argv[0] !== "-p") return { rest: argv }
  const next = argv[1]
  const subcommands = new Set(["show", "allow", "deny", "forget", "unknown", "preset", "localhost", "dir", "tool", "execute", "websearch", "mcp", "log"])
  if (!next || subcommands.has(next)) {
    const cwd = process.env.CORRAL_CWD || process.cwd()
    return { project: path.resolve(cwd), rest: argv.slice(1) }
  }
  const base = process.env.CORRAL_CWD || process.cwd()
  return { project: path.resolve(base, next), rest: argv.slice(2) }
}

function net(rawArgs: string[]): void {
  const { project, rest } = parseProjectFlag(rawArgs)
  const [sub, ...args] = rest
  const need = () => {
    if (!args.length) throw new CorralError(`net ${sub} needs an argument`)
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
      if (args[0] !== "on" && args[0] !== "off") throw new CorralError("net localhost needs on, off or reset")
      return setOverride("localhost", args[0] === "on", project)
    case "dir": {
      const [action, ...dirs] = args
      if (!dirs.length) throw new CorralError("net dir needs read|write|forget and at least one directory")
      if (action === "read") return addDirEntries("readDirs", dirs, project)
      if (action === "write") return addDirEntries("writeDirs", dirs, project)
      if (action === "forget") return forgetDirEntries(dirs, project)
      throw new CorralError(`unknown net dir action ${action ?? ""}`)
    }
    case "tool": {
      const [name, mode] = args
      if (!name || !mode) throw new CorralError("net tool needs <name> <allow|ask|deny|reset>")
      return setToolOverride(name, mode === "reset" ? null : (mode as ToolMode), project)
    }
    case "execute":
    case "websearch":
      if (!args[0]) throw new CorralError(`net ${sub} needs <allow|ask|deny|reset>`)
      return setOverride(sub, args[0] === "reset" ? null : args[0], project)
    case "mcp": {
      const [name, mode] = args
      if (!name || !mode) throw new CorralError("net mcp needs <name> <sandbox|host|deny|reset>")
      return setMcpOverride(name, mode === "reset" ? null : (mode as McpMode), project)
    }
    case "log": {
      const count = Number(args[0] ?? 50)
      if (!Number.isInteger(count) || count < 1) throw new CorralError("net log needs a positive count")
      for (const line of readLog(count)) {
        const e = JSON.parse(line)
        const target =
          e.kind === "tool"
            ? `${e.command}${e.args?.length ? " " + e.args.join(" ") : ""}`
            : e.kind === "command"
              ? `${e.command}${e.args?.length > 1 ? " " + e.args.slice(1).join(" ") : ""}`
              : `${e.host}:${e.port}`
        console.log(`${e.time} ${e.decision} ${target} ${e.root}`)
      }
      return
    }
    default:
      throw new CorralError(`unknown net command ${sub ?? ""}`)
  }
}

const [command, ...rest] = process.argv.slice(2)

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
  case "net":
    try {
      net(rest)
    } catch (error) {
      if (!(error instanceof CorralError)) throw error
      process.stderr.write(`corral: ${error.message}\n`)
      process.exit(1)
    }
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
