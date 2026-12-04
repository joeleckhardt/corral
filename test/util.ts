import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const repo = path.resolve(import.meta.dirname, "..")

/** A scratch project under the system temp dir (an allowed base root), cleaned up by the caller. */
export function tempProject(prefix = "corral-test-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

/** A scratch directory under ~/Projects. Unlike the temp dir, nono does not make it writable by default. */
export function projectsTemp(prefix = ".corral-test-"): string {
  const base = path.join(os.homedir(), "Projects")
  fs.mkdirSync(base, { recursive: true })
  return fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)))
}

export function sh(cwd: string, command: string): string {
  const result = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`)
  return result.stdout.trim()
}

/** A project with the files corral protects. */
export function seedProject(root: string): void {
  sh(root, "git init -q . && mkdir -p .opencode && touch .envrc opencode.json")
  fs.writeFileSync(path.join(root, "hello.txt"), "alpha\nbeta\ngamma\n")
}

export const home = os.homedir()
