import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { buildNonoCredentials } from "./credentials.ts"
import { loadPolicy, nonoNetwork } from "./network.ts"
import {
  appendGitConfigEnv,
  buildCommandPolicies,
  buildNonoCommand,
  CorralError,
  detectOnePasswordSigning,
  scrubEnv,
} from "./sandbox.ts"

function fail(message: string, code = 126): never {
  process.stderr.write(`corral: ${message}\n`)
  process.exit(code)
}

function resolveRealShell(candidate: string | undefined): string {
  const shell = candidate && path.isAbsolute(candidate) && fs.existsSync(candidate) ? candidate : "/bin/sh"
  // Guards against recursion if OpenCode ever hands us our own shim back.
  if (path.basename(fs.realpathSync(shell)).startsWith("corral")) return "/bin/sh"
  return shell
}

/** The directory the caller wants the shell in: `CORRAL_CWD` if it is the root or inside it, otherwise a refusal. */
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

/** Runs `<real shell> args...` inside nono. Fails closed: any problem means the command does not run. */
export function runShellWrap(args: string[]): void {
  const env = process.env
  const options = {
    allowedRoots: env.CORRAL_ALLOWED_ROOTS ? env.CORRAL_ALLOWED_ROOTS.split(path.delimiter) : undefined,
  }
  let nono
  let cwd: string
  let signing
  let keepEnv: string[] = []
  try {
    if (!env.CORRAL_ROOT) throw new CorralError("CORRAL_ROOT is not set; refusing to run unsandboxed")
    const policy = loadPolicy(env.CORRAL_ROOT)
    signing = detectOnePasswordSigning()
    const commandPolicies = buildCommandPolicies({
      root: env.CORRAL_ROOT,
      signing,
      tools: policy.tools,
      approvalSocket: env.CORRAL_APPROVAL_SOCKET,
      readDirs: policy.readDirs,
      writeDirs: policy.writeDirs,
      networkPolicy: { allow: policy.allow, unknown: policy.unknown, localhost: policy.localhost },
    })
    const creds = buildNonoCredentials(policy.credentials, env.CORRAL_APPROVAL_SOCKET)
    keepEnv = creds.hostEnvVars
    nono = buildNonoCommand({
      root: env.CORRAL_ROOT,
      command: resolveRealShell(env.CORRAL_REAL_SHELL),
      args,
      readDirs: policy.readDirs,
      writeDirs: policy.writeDirs,
      network: nonoNetwork(policy, env.CORRAL_APPROVAL_SOCKET),
      commandPolicies,
      credentialCapture: creds.credentialCapture,
      options,
    })
    cwd = resolveCwd(nono.root, env.CORRAL_CWD ?? process.cwd())
  } catch (error) {
    fail(`refused to sandbox this command: ${(error as Error).message}`)
  }

  let childEnv: Record<string, string> = { ...scrubEnv(env, keepEnv), TMPDIR: nono.tmpDir }
  // Point git at the shimmed `op-ssh-sign` on PATH instead of the absolute path in global git config.
  if (signing) childEnv = appendGitConfigEnv(childEnv, "gpg.ssh.program", "op-ssh-sign")
  const child = spawn(nono.bin, nono.args, { cwd, env: childEnv, stdio: "inherit" })
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward(signal))
  child.on("error", (error) => fail(`could not start nono: ${error.message}`))
  child.on("close", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    } else process.exit(code ?? 1)
  })
}
