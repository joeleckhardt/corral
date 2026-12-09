import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildNonoCommand, buildSeatbeltRules, CorralError, packageRoot, readSmallRegularFile, resolveGitCommonDir, scrubEnv, validateRoot } from "../src/sandbox.ts"
import { configDir, stateDir } from "../src/xdg.ts"
import { home, sh, tempProject } from "./util.ts"

const network = { block: true }
const cleanup: string[] = []
const scratch = (prefix?: string) => {
  const dir = tempProject(prefix)
  cleanup.push(dir)
  return dir
}
afterAll(() => cleanup.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))

describe("validateRoot", () => {
  test("refuses /, $HOME, its parents, and the allowed base roots themselves", () => {
    for (const bad of ["/", home, path.dirname(home), path.join(home, "Projects"), os.tmpdir()]) {
      expect(() => validateRoot(bad)).toThrow(CorralError)
    }
  })

  test("refuses empty, relative, missing and non-directory roots", () => {
    const dir = scratch()
    fs.writeFileSync(path.join(dir, "file"), "")
    for (const bad of ["", "relative/dir", path.join(dir, "missing"), path.join(dir, "file"), undefined, 42]) {
      expect(() => validateRoot(bad)).toThrow(CorralError)
    }
  })

  test("refuses directories outside every allowed root", () => {
    expect(() => validateRoot("/usr/local")).toThrow(/not inside an allowed root/)
  })

  test("allows subdirectories of allowed roots and returns the realpath", () => {
    const dir = scratch()
    expect(validateRoot(dir)).toBe(dir)
    const link = path.join(dir, "link")
    fs.mkdirSync(path.join(dir, "real"))
    fs.symlinkSync(path.join(dir, "real"), link)
    expect(validateRoot(link)).toBe(path.join(dir, "real"))
  })

  test("a symlink out of an allowed root does not pass", () => {
    const dir = scratch()
    const link = path.join(dir, "escape")
    fs.symlinkSync("/usr/local", link)
    expect(() => validateRoot(link)).toThrow(/not inside an allowed root/)
  })

  test("extra allowed roots from options extend the defaults", () => {
    const base = fs.mkdtempSync(path.join(home, ".corral-test-"))
    cleanup.push(base)
    const project = path.join(base, "proj")
    fs.mkdirSync(project)
    expect(() => validateRoot(project)).toThrow(/not inside an allowed root/)
    expect(validateRoot(project, { allowedRoots: [base] })).toBe(fs.realpathSync(project))
    expect(() => validateRoot(base, { allowedRoots: [base] })).toThrow(CorralError)
  })

  test("refuses roots with characters that cannot be quoted safely", () => {
    const dir = scratch()
    const weird = path.join(dir, 'a"b')
    fs.mkdirSync(weird)
    expect(() => validateRoot(weird)).toThrow(/unsupported characters/)
  })
})

describe("scrubEnv", () => {
  test("removes secret-looking variables, CORRAL_* handoff variables and NONO_* controls", () => {
    const scrubbed = scrubEnv({
      OPENAI_API_KEY: "a",
      ANTHROPIC_API_KEY: "a",
      GITHUB_TOKEN: "a",
      GH_TOKEN: "a",
      AWS_SECRET_ACCESS_KEY: "a",
      AWS_SESSION_TOKEN: "a",
      MY_CUSTOM_SECRET: "a",
      DB_PASSWORD: "a",
      REQUESTY_API_KEY: "a",
      OPENROUTER_FOO: "a",
      DATABASE_URL: "a",
      SSH_AUTH_SOCK: "a",
      NPM_TOKEN: "a",
      CORRAL_ROOT: "/x",
      CORRAL_REAL_SHELL: "/bin/zsh",
      NONO_ALLOW_NET: "1",
      NONO_PROFILE: "x",
      PATH: "/bin",
      HOME: "/h",
      TERM: "xterm",
      USER: "u",
      LANG: "C",
      LC_ALL: "C",
      TMPDIR: "/t",
      KEYBOARD_LAYOUT: "us",
      MONKEY: "x",
    })
    expect(Object.keys(scrubbed).sort()).toEqual(["HOME", "KEYBOARD_LAYOUT", "LANG", "LC_ALL", "MONKEY", "PATH", "TERM", "TMPDIR", "USER"])
  })

  test("variables explicitly kept survive, undefined values are dropped", () => {
    expect(scrubEnv({ MY_TOKEN: "t", GONE: undefined }, ["MY_TOKEN"])).toEqual({ MY_TOKEN: "t" })
  })
})

describe("git worktrees", () => {
  function makeWorktree() {
    const base = scratch("corral-wt-")
    const main = path.join(base, "main")
    const wt = path.join(base, "wt")
    fs.mkdirSync(main)
    sh(main, "git init -q . && git -c user.email=a@b -c user.name=n commit -q --allow-empty -m init")
    sh(main, `git worktree add -q ${wt} -b feature`)
    return { main, wt, base }
  }

  test("regular repos and plain directories have no common dir", () => {
    const dir = scratch()
    expect(resolveGitCommonDir(dir)).toBeNull()
    sh(dir, "git init -q .")
    expect(resolveGitCommonDir(dir)).toBeNull()
  })

  test("a worktree resolves to the main repository's .git and gets protected rules", () => {
    const { main, wt } = makeWorktree()
    const common = resolveGitCommonDir(wt)
    expect(common).toBe(path.join(main, ".git"))
    const rules = buildSeatbeltRules(wt, common).join("\n")
    expect(rules).toContain(`(subpath "${path.join(wt, ".opencode")}")`)
    expect(rules).toContain(`(subpath "${path.join(main, ".git/hooks")}")`)
    expect(rules).toContain(`(literal "${path.join(main, ".git/config")}")`)
  })

  test("symlinked or oversized worktree metadata is rejected", () => {
    const { wt, main } = makeWorktree()
    const gitDir = path.join(main, ".git/worktrees/wt")
    const real = path.join(gitDir, "commondir")
    fs.renameSync(real, real + ".bak")
    fs.symlinkSync(real + ".bak", real)
    expect(() => resolveGitCommonDir(wt)).toThrow(/cannot resolve the git common dir/)
    fs.rmSync(real)
    fs.writeFileSync(real, "../..\n" + " ".repeat(8192))
    expect(() => resolveGitCommonDir(wt)).toThrow(/cannot resolve the git common dir/)
    fs.writeFileSync(real, "../..\n")
    expect(resolveGitCommonDir(wt)).toBe(path.join(main, ".git"))
  })

  test("a relative back-pointer is resolved against the worktree's git dir", () => {
    const { wt, main } = makeWorktree()
    const back = path.join(main, ".git/worktrees/wt/gitdir")
    fs.writeFileSync(back, path.relative(path.dirname(back), path.join(wt, ".git")) + "\n")
    expect(resolveGitCommonDir(wt)).toBe(path.join(main, ".git"))
    fs.writeFileSync(back, path.relative(process.cwd(), path.join(wt, ".git")) + "\n")
    if (path.relative(process.cwd(), path.join(wt, ".git")) !== path.relative(path.dirname(back), path.join(wt, ".git"))) {
      expect(() => resolveGitCommonDir(wt)).toThrow(/does not belong to worktree/)
    }
  })

  test("forged worktree pointers are rejected", () => {
    const { main, base } = makeWorktree()
    const victim = path.join(base, "victim")
    fs.mkdirSync(path.join(victim, ".git"), { recursive: true })
    fs.writeFileSync(path.join(victim, ".git", "commondir"), "..")
    const forged = scratch("corral-forged-")
    fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${path.join(main, ".git/worktrees/wt")}\n`)
    expect(() => resolveGitCommonDir(forged)).toThrow(/does not belong to worktree/)
    fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${path.join(victim, ".git")}\n`)
    expect(() => resolveGitCommonDir(forged)).toThrow(CorralError)
    fs.writeFileSync(path.join(forged, ".git"), "garbage")
    expect(() => resolveGitCommonDir(forged)).toThrow(/not a valid worktree pointer/)
  })
})

describe("readSmallRegularFile", () => {
  test("reads regular files and rejects symlinks, directories, FIFOs and big files", () => {
    const dir = scratch()
    fs.writeFileSync(path.join(dir, "ok"), " hi \n")
    fs.symlinkSync(path.join(dir, "ok"), path.join(dir, "link"))
    fs.writeFileSync(path.join(dir, "big"), "x".repeat(5000))
    sh(dir, "mkfifo fifo")
    expect(readSmallRegularFile(path.join(dir, "ok"))).toBe("hi")
    for (const bad of ["link", "big", "fifo", "missing", "."]) expect(readSmallRegularFile(path.join(dir, bad)), bad).toBeUndefined()
  })
})

describe("seatbelt rules", () => {
  test("always protect the package, the profile directory and .git, even before git init", () => {
    const dir = scratch()
    const rules = buildSeatbeltRules(dir).join("\n")
    expect(rules).toContain(`(subpath "${fs.realpathSync(packageRoot)}")`)
    expect(rules).toContain(`(subpath "${path.join(home, ".local/state/corral/profiles")}")`)
    expect(rules).toContain(`(literal "${path.join(dir, ".git")}")`)
    expect(rules).toContain(`(literal "${path.join(dir, ".git/config.worktree")}")`)
  })

  test("protect corral's config and state directories", () => {
    const rules = buildSeatbeltRules(scratch()).join("\n")
    expect(rules).toContain(`(subpath "${configDir()}")`)
    expect(rules).toContain(`(subpath "${stateDir()}")`)
  })

  test("a symlinked policy file also protects its target", () => {
    const base = scratch()
    const real = path.join(base, "policy.json")
    fs.writeFileSync(real, "{}")
    fs.mkdirSync(path.join(base, "config"))
    fs.symlinkSync(real, path.join(base, "config/network.json"))
    const saved = process.env.CORRAL_CONFIG_DIR
    process.env.CORRAL_CONFIG_DIR = path.join(base, "config")
    try {
      expect(buildSeatbeltRules(scratch())).toContain(`(deny file-write* (literal "${real}"))`)
    } finally {
      if (saved === undefined) delete process.env.CORRAL_CONFIG_DIR
      else process.env.CORRAL_CONFIG_DIR = saved
    }
  })

  test("symlinked protected paths also protect their real targets", () => {
    const dir = scratch()
    fs.writeFileSync(path.join(dir, "real"), "")
    fs.mkdirSync(path.join(dir, "realdir"))
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, ".envrc"))
    fs.symlinkSync(path.join(dir, "realdir"), path.join(dir, ".opencode"))
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "opencode.jsonc"))
    const rules = buildSeatbeltRules(dir).join("\n")
    expect(rules).toContain(`(literal "${path.join(dir, "real")}")`)
    expect(rules).toContain(`(subpath "${path.join(dir, "realdir")}")`)
  })
})

describe("nono profile", () => {
  test("the generated profile validates and the command line targets it", () => {
    const dir = scratch()
    sh(dir, "git init -q .")
    const command = buildNonoCommand({ root: dir, command: "/bin/sh", args: ["-c", "true"], network })
    expect(command.args.slice(0, 5)).toEqual(["run", "--silent", "--no-diagnostics", "--profile", command.profilePath])
    expect(command.args).toContain("--allow")
    expect(command.args).not.toContain("--workdir")
    expect(command.profilePath.startsWith(path.join(home, ".local/state/corral/profiles"))).toBe(true)
    expect(command.args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "true"])
    const withRead = buildNonoCommand({ root: dir, command: "/bin/sh", readFiles: ["/bin/sh"], network })
    expect(withRead.args).toContain("--read-file")
    expect(withRead.args[withRead.args.indexOf("--read-file") + 1]).toBe("/bin/sh")
    const result = spawnSync(command.bin, ["profile", "validate", command.profilePath], { encoding: "utf8" })
    expect(result.status).toBe(0)
    expect(fs.statSync(command.profilePath).mode & 0o777).toBe(0o600)
  })

  test("fails closed for invalid roots and a missing nono", () => {
    expect(() => buildNonoCommand({ root: "/", command: "/bin/sh", network })).toThrow(CorralError)
    expect(() => buildNonoCommand({ root: scratch(), command: "/bin/sh", network, options: { nonoBin: "/nonexistent/nono" } })).toThrow(/nono not found/)
  })
})
