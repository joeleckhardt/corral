import pkg from "../package.json" with { type: "json" }
import { runHelperServer } from "./helper.ts"
import { runShellWrap } from "./shell-wrapper.ts"

const USAGE = `corral ${pkg.version}: run OpenCode's shell and file tools inside a nono sandbox

Usage:
  corral shell-wrap <shell args...>   run a shell inside nono (CORRAL_ROOT selects the project)
  corral helper --serve               JSON-lines file helper (started by the plugin inside nono)
  corral version
`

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
