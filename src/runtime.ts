import fs from "node:fs"
import path from "node:path"
import { CorralError, packageRoot, which } from "./sandbox.ts"

export interface HelperRuntime {
  command: string
  args: string[]
  env: Record<string, string>
}

const cli = path.join(packageRoot, "src/cli.ts")

/** Picks a JS runtime that can run `src/cli.ts` directly: OpenCode's own Bun (BUN_BE_BUN=1) or a real bun. */
export function resolveRuntime(helperArgs: string[] = ["helper", "--serve"]): HelperRuntime {
  const args = ["--no-env-file", cli, ...helperArgs]
  const exec = fs.realpathSync(process.execPath)
  const name = path.basename(exec)
  if (name.startsWith("opencode")) return { command: exec, args, env: { BUN_BE_BUN: "1" } }
  if (name === "bun" || name === "bun.exe") return { command: exec, args, env: {} }

  const opencode = which("opencode")
  if (opencode) return { command: fs.realpathSync(opencode), args, env: { BUN_BE_BUN: "1" } }
  const bun = which("bun")
  if (bun) return { command: fs.realpathSync(bun), args, env: {} }
  throw new CorralError("no JavaScript runtime found for the corral helper (need opencode or bun on PATH)")
}
