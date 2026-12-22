import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  appendGitConfigEnv,
  buildCommandPolicies,
  buildNonoCommand,
  buildOnePasswordCommandPolicies,
  buildSeatbeltRules,
  cleanTempDirs,
  CorralError,
  detectOnePasswordSigning,
  globalGitConfigFiles,
  packageRoot,
  projectTempDir,
  readSmallRegularFile,
  resolveGitCommonDir,
  scrubEnv,
  validateRoot,
} from "../src/sandbox.ts"
import { configDir, stateDir } from "../src/xdg.ts"
import { home, projectsTemp, sh, tempProject } from "./util.ts"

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
    fs.symlinkSync(real, path.join(base, "config/policy.json"))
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

describe("rootAccess none", () => {
  test("grants nothing inside the root but still validates it", () => {
    const dir = scratch()
    sh(dir, "git init -q .")
    const args = buildNonoCommand({ root: dir, command: "/bin/sh", network, rootAccess: "none" }).args
    expect(args).not.toContain("--allow")
    expect(buildNonoCommand({ root: dir, command: "/bin/sh", network }).args).toContain("--allow")
    expect(() => buildNonoCommand({ root: "/", command: "/bin/sh", network, rootAccess: "none" })).toThrow(CorralError)
  })

  test("a sandboxed process cannot write to the root", () => {
    const dir = projectsTemp()
    cleanup.push(dir)
    const command = buildNonoCommand({
      root: dir,
      command: "/bin/sh",
      args: ["-c", `echo x > ${dir}/probe`],
      network,
      rootAccess: "none",
    })
    const result = spawnSync(command.bin, command.args, { cwd: packageRoot, encoding: "utf8" })
    expect(result.stderr).toContain("Operation not permitted")
    expect(fs.existsSync(path.join(dir, "probe"))).toBe(false)
  })
})

describe("buildCommandPolicies", () => {
  const sandboxOf = (policies: Record<string, any> | undefined) => policies?.commands.sh.from.session.sandbox
  const build = (networkPolicy: { allow: string[]; unknown: "allow" | "ask" | "deny"; localhost: boolean }) =>
    sandboxOf(buildCommandPolicies({ root: scratch(), tools: { sh: "allow" }, networkPolicy }))

  test("only unknown=allow opens every domain", () => {
    expect(build({ allow: [], unknown: "allow", localhost: false }).network.allow_domain).toEqual(["*"])
    expect(build({ allow: ["a.com"], unknown: "allow", localhost: false }).network.allow_domain).toEqual(["a.com", "*"])
  })

  test("ask and deny never fall back to every domain", () => {
    expect(build({ allow: [], unknown: "ask", localhost: false }).network.allow_domain).toEqual([])
    expect(build({ allow: [], unknown: "deny", localhost: false }).network.allow_domain).toEqual([])
    expect(build({ allow: ["a.com"], unknown: "deny", localhost: false }).network.allow_domain).toEqual(["a.com"])
  })

  test("the sub-sandbox keeps the project's protected paths read-only", () => {
    const dir = scratch()
    sh(dir, "git init -q .")
    const sandbox = sandboxOf(buildCommandPolicies({ root: dir, tools: { sh: "allow" } }))
    expect(sandbox.unsafe_macos_seatbelt_rules).toEqual(buildSeatbeltRules(dir))
    expect(sandbox.unsafe_macos_seatbelt_rules).toContain(`(deny file-write* (subpath ${JSON.stringify(path.join(dir, ".git/hooks"))}))`)
  })

  test("generated profile validates with nono", () => {
    const dir = scratch()
    const commandPolicies = buildCommandPolicies({ root: dir, tools: { sh: "allow" } })
    const command = buildNonoCommand({ root: dir, command: "/bin/sh", network, commandPolicies })
    expect(spawnSync(command.bin, ["profile", "validate", command.profilePath], { encoding: "utf8" }).status).toBe(0)
  })

  test("a mediated tool can run system binaries and git, with the project's TMPDIR", () => {
    const dir = scratch()
    sh(dir, "git init -q .")
    const commandPolicies = buildCommandPolicies({ root: dir, tools: { sh: "allow" } })
    const command = buildNonoCommand({ root: dir, command: "/bin/sh", args: ["-c", `sh -c 'test -x /usr/bin/security && git rev-parse --git-dir && echo "$TMPDIR"'`], network, commandPolicies })
    const result = spawnSync(command.bin, command.args, { cwd: dir, encoding: "utf8", env: { ...scrubEnv(process.env), TMPDIR: command.tmpDir } })
    expect(result.stdout.trim().split("\n")).toEqual([".git", projectTempDir(dir)])
  })
})

describe("globalGitConfigFiles", () => {
  test("follows includeIf targets that apply to the root", () => {
    const home = scratch("corral-home-")
    const work = path.join(home, "work")
    const repo = path.join(work, "repo")
    fs.mkdirSync(repo, { recursive: true })
    sh(repo, "git init -q .")
    fs.writeFileSync(path.join(work, ".gitconfig.work"), "[user]\n  name = Work\n")
    fs.writeFileSync(path.join(home, ".gitconfig"), `[includeIf "gitdir:${work}/"]\n  path = ${path.join(work, ".gitconfig.work")}\n`)
    const files = globalGitConfigFiles(repo, home)
    expect(files).toContain(path.join(home, ".gitconfig"))
    expect(files).toContain(path.join(work, ".gitconfig.work"))
    expect(globalGitConfigFiles(home, home)).toEqual([path.join(home, ".gitconfig")])
  })
})

describe("1Password commit signing", () => {
  test("detectOnePasswordSigning requires op-ssh-sign executable and a real unix socket", async () => {
    const dir = scratch("corral-op-")
    const fakeBin = path.join(dir, "op-ssh-sign")
    const otherBin = path.join(dir, "ssh-keygen")
    const signers = path.join(dir, "allowed_signers")
    const keyFile = path.join(dir, "signing.pub")
    const sockPath = path.join(dir, "agent.sock")
    fs.writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 })
    fs.writeFileSync(otherBin, "#!/bin/sh\n", { mode: 0o755 })
    fs.writeFileSync(signers, "a@b ssh-ed25519 AAAA\n")
    fs.writeFileSync(keyFile, "ssh-ed25519 AAAA\n")

    const net = await import("node:net")
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
    try {
      expect(detectOnePasswordSigning({ program: undefined, sockets: [sockPath] })).toBeUndefined()
      expect(detectOnePasswordSigning({ program: otherBin, sockets: [sockPath] })).toBeUndefined()
      expect(detectOnePasswordSigning({ program: fakeBin, sockets: [path.join(dir, "missing.sock")] })).toBeUndefined()

      const detected = detectOnePasswordSigning({
        program: fakeBin,
        allowedSignersFile: signers,
        signingKey: keyFile,
        sockets: [sockPath],
      })
      expect(detected).toEqual({
        executable: fs.realpathSync(fakeBin),
        socket: path.join(fs.realpathSync(dir), "agent.sock"),
        readFiles: [fs.realpathSync(signers), fs.realpathSync(keyFile)],
      })

      // A symlink to the socket (such as ~/.1password/agent.sock) resolves to the real socket path.
      const linkSock = path.join(dir, "link.sock")
      fs.symlinkSync(sockPath, linkSock)
      const viaLink = detectOnePasswordSigning({ program: fakeBin, sockets: [linkSock] })
      expect(viaLink?.socket).toBe(path.join(fs.realpathSync(dir), "agent.sock"))

      // Inline public keys are not treated as files.
      const inline = detectOnePasswordSigning({
        program: fakeBin,
        signingKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAtest",
        sockets: [sockPath],
      })
      expect(inline?.readFiles).toEqual([])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("generated profile with 1Password command policy validates with nono", () => {
    const dir = scratch()
    const commandPolicies = buildOnePasswordCommandPolicies(
      { executable: "/bin/sh", socket: "/tmp/corral-fake-agent.sock", readFiles: ["/etc/hosts"] },
      projectTempDir(dir),
    )
    const command = buildNonoCommand({ root: dir, command: "/bin/sh", args: ["-c", "true"], network, commandPolicies })
    const result = spawnSync(command.bin, ["profile", "validate", command.profilePath], { encoding: "utf8" })
    expect(result.status).toBe(0)
    const profile = JSON.parse(fs.readFileSync(command.profilePath, "utf8"))
    expect(profile.command_policies.commands["op-ssh-sign"].executable).toBe("/bin/sh")
    expect(profile.command_policies.commands["op-ssh-sign"].from.session.sandbox.unix_socket_bind).toEqual(["/tmp/corral-fake-agent.sock"])
    expect(profile.command_policies.commands["op-ssh-sign"].from.session.invocation_policy.default).toBe("deny")
  })

  test("appendGitConfigEnv preserves existing GIT_CONFIG_* entries", () => {
    expect(appendGitConfigEnv({ PATH: "/bin" }, "gpg.ssh.program", "op-ssh-sign")).toEqual({
      PATH: "/bin",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "gpg.ssh.program",
      GIT_CONFIG_VALUE_0: "op-ssh-sign",
    })
    expect(
      appendGitConfigEnv(
        { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "1" },
        "gpg.ssh.program",
        "op-ssh-sign",
      ),
    ).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "1",
      GIT_CONFIG_KEY_1: "gpg.ssh.program",
      GIT_CONFIG_VALUE_1: "op-ssh-sign",
    })
  })
})

describe("per-project TMPDIR", () => {
  test("each root gets its own private directory under the state directory", () => {
    const a = scratch()
    const b = scratch()
    const dirA = projectTempDir(a)
    expect(projectTempDir(a)).toBe(dirA)
    expect(projectTempDir(b)).not.toBe(dirA)
    expect(dirA.startsWith(path.join(fs.realpathSync(stateDir()), "tmp") + path.sep)).toBe(true)
    for (const dir of [dirA, path.dirname(dirA)]) expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  })

  test("refuses a directory that is not private", () => {
    const root = scratch()
    const dir = projectTempDir(root)
    fs.chmodSync(dir, 0o755)
    try {
      expect(() => projectTempDir(root)).toThrow(/private directory/)
    } finally {
      fs.chmodSync(dir, 0o700)
    }
  })

  const probe = (root: string, script: string) => {
    const command = buildNonoCommand({ root, command: "/bin/sh", args: ["-c", script], network })
    return spawnSync(command.bin, command.args, { cwd: root, encoding: "utf8", env: { ...scrubEnv(process.env), TMPDIR: command.tmpDir } })
  }

  test("a sandboxed process can use only its own TMPDIR, even when the project lives under the host temp directory", () => {
    const root = scratch()
    const secrets = [path.join(os.tmpdir(), `corral-probe-${process.pid}`), "/tmp/corral-probe-" + process.pid]
    for (const secret of secrets) fs.writeFileSync(secret, "secret")
    try {
      expect(root.startsWith("/private/var/folders/")).toBe(true)
      const result = probe(
        root,
        `echo ok > "$TMPDIR/x" && echo ok > ./inside && cat ./inside > /dev/null && echo hi > /dev/null && echo start;
         for f in /tmp/x /private/tmp/x /private/var/folders/x; do ( echo a > $f ) 2>&1 | grep -c 'Operation not permitted'; done;
         for f in ${secrets.join(" ")}; do ( cat $f ) 2>&1 | grep -c 'Operation not permitted'; done`,
      )
      expect(result.stdout.split("\n").filter(Boolean)).toEqual(["start", "1", "1", "1", "1", "1"])
      expect(fs.readFileSync(path.join(projectTempDir(root), "x"), "utf8")).toBe("ok\n")
      expect(fs.readFileSync(path.join(root, "inside"), "utf8")).toBe("ok\n")
    } finally {
      for (const secret of secrets) fs.rmSync(secret, { force: true })
    }
  })

  test("a project under another project's TMPDIR is not reachable", () => {
    const a = scratch()
    const b = scratch()
    fs.writeFileSync(path.join(projectTempDir(b), "note"), "b's temp file")
    const result = probe(a, `cat ${path.join(projectTempDir(b), "note")}`)
    expect(result.stderr).toContain("Operation not permitted")
  })

  test("the state directory stays read-only around the TMPDIR", () => {
    const root = scratch()
    const result = probe(root, `echo x > ${path.join(stateDir(), "probe")} || echo denied; echo x > ${path.join(path.dirname(projectTempDir(root)), "probe")} || echo denied`)
    expect(result.stdout.match(/denied/g)?.length).toBe(2)
  })

  test("mediated tool sub-sandboxes use the project's TMPDIR instead of the host's", () => {
    const root = scratch()
    const commandPolicies = buildCommandPolicies({ root, tools: { sh: "allow" } }) as any
    const sandbox = commandPolicies.commands.sh.from.session.sandbox
    expect(sandbox.fs_write).toContain(projectTempDir(root))
    for (const key of ["fs_read", "fs_write"]) expect(sandbox[key]).not.toContain("/tmp")
    for (const key of ["fs_read", "fs_write"]) expect(sandbox[key]).not.toContain("$TMPDIR")
    const op = buildOnePasswordCommandPolicies({ executable: "/bin/sh", socket: "/x.sock", readFiles: [] }, projectTempDir(root)) as any
    expect(op.commands["op-ssh-sign"].from.session.sandbox.fs_write).toEqual([projectTempDir(root)])
  })

  test("cleanTempDirs prunes stale files and empty directories without touching fresh ones or symlink targets", () => {
    const saved = process.env.CORRAL_STATE_DIR
    const state = scratch("corral-state-")
    process.env.CORRAL_STATE_DIR = state
    try {
      const a = scratch()
      const b = scratch()
      const dirA = projectTempDir(a)
      const dirB = projectTempDir(b)
      const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)

      const oldFile = path.join(dirA, "old.txt")
      const freshFile = path.join(dirA, "fresh.txt")
      const oldNested = path.join(dirA, "nested")
      const oldNestedFile = path.join(oldNested, "inner.txt")
      const outsideTarget = path.join(a, "keep-me")
      const oldLink = path.join(dirA, "link")
      fs.writeFileSync(oldFile, "old")
      fs.writeFileSync(freshFile, "fresh")
      fs.mkdirSync(oldNested)
      fs.writeFileSync(oldNestedFile, "inner")
      fs.writeFileSync(outsideTarget, "safe")
      fs.symlinkSync(outsideTarget, oldLink)
      for (const p of [oldFile, oldNestedFile, oldNested]) fs.utimesSync(p, oldTime, oldTime)
      fs.lutimesSync(oldLink, oldTime, oldTime)

      const staleB = path.join(dirB, "stale.txt")
      fs.writeFileSync(staleB, "stale")
      fs.utimesSync(staleB, oldTime, oldTime)
      fs.utimesSync(dirB, oldTime, oldTime)

      const scoped = cleanTempDirs({ root: a })
      expect(scoped.removed).toBe(4) // oldFile, oldNestedFile, oldNested, oldLink
      expect(fs.existsSync(oldFile)).toBe(false)
      expect(fs.existsSync(oldNested)).toBe(false)
      expect(fs.existsSync(oldLink)).toBe(false)
      expect(fs.existsSync(outsideTarget)).toBe(true)
      expect(fs.existsSync(freshFile)).toBe(true)
      expect(fs.existsSync(staleB)).toBe(true)

      const all = cleanTempDirs()
      expect(all.removed).toBe(2) // staleB, dirB
      expect(fs.existsSync(dirB)).toBe(false)
      expect(fs.existsSync(freshFile)).toBe(true)

      const force = cleanTempDirs({ root: a, maxAgeMs: 0 })
      expect(force.removed).toBe(1) // freshFile
      expect(fs.existsSync(freshFile)).toBe(false)
      expect(fs.existsSync(dirA)).toBe(true)
    } finally {
      if (saved === undefined) delete process.env.CORRAL_STATE_DIR
      else process.env.CORRAL_STATE_DIR = saved
    }
  })
})

describe("mediated tool argument denies", () => {
  test("built-in presets deny credential export even when the tool is allowed or asked", () => {
    const dir = scratch()
    const bin = scratch("corral-bin-")
    const saved = process.env.PATH
    for (const name of ["gh", "glab", "aws", "kubectl", "terraform"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 })
    process.env.PATH = `${bin}${path.delimiter}${saved}`
    try {
      const policies = buildCommandPolicies({
        root: dir,
        tools: { gh: "allow", glab: "ask", aws: "allow", kubectl: "allow", terraform: "allow" },
        approvalSocket: "/tmp/corral-fake-approval.sock",
      }) as any
      const deny = (name: string) => policies.commands[name].from.session.invocation_policy.deny
      expect(policies.commands.gh.from.session.invocation_policy.default).toBe("allow")
      expect(policies.commands.glab.from.session.invocation_policy.default).toBe("approve")
      expect(deny("gh")).toContainEqual({ argv: { contains: ["auth", "token"] }, reason: expect.any(String) })
      expect(deny("gh")).toContainEqual({ argv: { contains: ["--show-token"] }, reason: expect.any(String) })
      expect(deny("glab")).toContainEqual({ argv: { contains: ["--show-token"] }, reason: expect.any(String) })
      expect(deny("aws")).toContainEqual({ argv: { contains: ["configure", "export-credentials"] }, reason: expect.any(String) })
      expect(deny("kubectl")).toContainEqual({ argv: { contains: ["config", "view"] }, reason: expect.any(String) })
      expect(policies.commands.terraform.from.session.invocation_policy.deny).toBeUndefined()

      const command = buildNonoCommand({ root: dir, command: "/bin/sh", network, commandPolicies: policies })
      expect(spawnSync(command.bin, ["profile", "validate", command.profilePath], { encoding: "utf8" }).status).toBe(0)
    } finally {
      process.env.PATH = saved
    }
  })

  test("a tool that is denied outright gets no extra rules", () => {
    const bin = scratch("corral-bin-")
    fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\n", { mode: 0o755 })
    const saved = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${saved}`
    try {
      const policies = buildCommandPolicies({ root: scratch(), tools: { gh: "deny" } }) as any
      expect(policies.commands.gh.from.session.invocation_policy).toEqual({ default: "deny" })
    } finally {
      process.env.PATH = saved
    }
  })
})
