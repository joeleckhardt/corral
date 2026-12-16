import pkg from "../package.json" with { type: "json" }
import { runHelperServer } from "./helper.ts"
import { addEntries, configFile, forgetEntries, loadPolicy, overridesFile, readLog, setOverride } from "./network.ts"
import { CorralError } from "./sandbox.ts"
import { runShellWrap } from "./shell-wrapper.ts"
import { runWebfetchWorker } from "./webfetch.ts"

const USAGE = `corral ${pkg.version}: run OpenCode's shell and file tools inside a nono sandbox

Usage:
  corral shell-wrap <shell args...>   run a shell inside nono (CORRAL_ROOT selects the project)
  corral helper --serve               JSON-lines file helper (started by the plugin inside nono)
  corral net show                     the merged network policy and its files
  corral net allow|deny <host>...     add to the overrides (moves the entry out of the other list)
  corral net forget <host>...         remove from the overrides
  corral net unknown <allow|ask|deny> what to do with hosts on neither list
  corral net localhost <on|off>       let the sandbox reach localhost ports
  corral net preset <name|none>       nono network profile (minimal, developer, claude-code, codex, opencode, enterprise)
  corral net log [n]                  the last n network decisions (default 50)
  corral version
`

function net([sub, ...args]: string[]): void {
  const need = () => {
    if (!args.length) throw new CorralError(`net ${sub} needs an argument`)
  }
  switch (sub) {
    case "show":
      console.log(JSON.stringify({ config: configFile(), overrides: overridesFile(), policy: loadPolicy() }, null, 2))
      return
    case "allow":
    case "deny":
      need()
      return addEntries(sub, args)
    case "forget":
      need()
      return forgetEntries(args)
    case "unknown":
    case "preset":
      need()
      return setOverride(sub, args[0]!)
    case "localhost":
      if (args[0] !== "on" && args[0] !== "off") throw new CorralError("net localhost needs on or off")
      return setOverride("localhost", args[0] === "on")
    case "log": {
      const count = Number(args[0] ?? 50)
      if (!Number.isInteger(count) || count < 1) throw new CorralError("net log needs a positive count")
      for (const line of readLog(count)) {
        const e = JSON.parse(line)
        console.log(`${e.time} ${e.decision} ${e.host}:${e.port} ${e.root}`)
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
