import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { buildNonoCredentials } from "./credentials.ts"
import { loadPolicy, mcpMode, nonoNetwork } from "./network.ts"
import { buildNonoCommand, CorralError, scrubEnv } from "./sandbox.ts"

function fail(message: string, code = 126): never {
  process.stderr.write(`corral: ${message}\n`)
  process.exit(code)
}

/** The directory the server wants: `CORRAL_MCP_CWD` if it is the root or inside it, otherwise a refusal. */
function resolveCwd(root: string, requested: string | undefined): string {
  if (!requested) return root
  let cwd: string
  try {
    cwd = fs.realpathSync(requested)
  } catch {
    throw new CorralError(`working directory does not exist: ${requested}`)
  }
  if (cwd !== root && !cwd.startsWith(root + path.sep)) {
    throw new CorralError(`working directory ${cwd} is outside the sandbox root ${root}`)
  }
  return cwd
}

/** Runs an MCP server command as the policy for `CORRAL_MCP_NAME` says: inside nono, on the host, or not at all. Fails closed. */
export function runMcpWrap(args: string[]): void {
  const env = process.env
  const [command, ...commandArgs] = args[0] === "--" ? args.slice(1) : args
  const name = env.CORRAL_MCP_NAME
  let bin: string
  let binArgs: string[]
  let cwd: string
  let childEnv: Record<string, string>
  try {
    if (!command) throw new CorralError("no MCP server command given")
    if (!env.CORRAL_ROOT) throw new CorralError("CORRAL_ROOT is not set; refusing to run unsandboxed")
    if (!name) throw new CorralError("CORRAL_MCP_NAME is not set")
    const policy = loadPolicy(env.CORRAL_ROOT)
    const mode = mcpMode(policy, name)
    if (mode === "deny") throw new CorralError(`MCP server "${name}" is denied by policy`)
    if (mode === "host") {
      bin = command
      binArgs = commandArgs
      cwd = env.CORRAL_MCP_CWD || env.CORRAL_ROOT
      childEnv = Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("CORRAL_")),
      )
    } else {
      const creds = buildNonoCredentials(policy.credentials, env.CORRAL_APPROVAL_SOCKET)
      const nono = buildNonoCommand({
        root: env.CORRAL_ROOT,
        command,
        args: commandArgs,
        readDirs: policy.readDirs,
        writeDirs: policy.writeDirs,
        network: nonoNetwork(policy, env.CORRAL_APPROVAL_SOCKET),
        credentialCapture: creds.credentialCapture,
        options: {
          allowedRoots: env.CORRAL_ALLOWED_ROOTS ? env.CORRAL_ALLOWED_ROOTS.split(path.delimiter) : undefined,
          nonoBin: env.CORRAL_NONO_BIN || undefined,
        },
      })
      bin = nono.bin
      binArgs = nono.args
      cwd = resolveCwd(nono.root, env.CORRAL_MCP_CWD)
      // Only variables the MCP config sets itself (or env:// proxy credentials nono replaces with a phantom token) are kept for nono.
      const keep = [...(env.CORRAL_MCP_KEEP_ENV ?? "").split(",").filter(Boolean), ...creds.hostEnvVars]
      childEnv = { ...scrubEnv(env, keep), TMPDIR: nono.tmpDir }
    }
  } catch (error) {
    fail(`refused to start MCP server${name ? ` "${name}"` : ""}: ${(error as Error).message}`)
  }

  const child = spawn(bin, binArgs, { cwd, env: childEnv, stdio: "inherit" })
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward(signal))
  child.on("error", (error) => fail(`could not start MCP server: ${error.message}`))
  child.on("close", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    } else process.exit(code ?? 1)
  })
}
