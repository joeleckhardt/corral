import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { HelperClient } from "../src/helper-client.ts"
import type { PingResult } from "../src/types.ts"
import { home, projectsTemp, repo, seedProject, sh, tempProject } from "./util.ts"

setDefaultTimeout(30_000)

const root = tempProject("corral-int-")
const outside = projectsTemp(".corral-outside-")
const helper = new HelperClient(root)
const file = (name: string) => path.join(root, name)

beforeAll(() => {
  seedProject(root)
  fs.writeFileSync(path.join(outside, "secret.txt"), "top secret\n")
  fs.symlinkSync(path.join(outside, "secret.txt"), file("escape-link"))
  fs.writeFileSync(file("many.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n")
  fs.mkdirSync(file("dir/sub"), { recursive: true })
  fs.writeFileSync(file("dir/b.txt"), "b")
  fs.writeFileSync(file("dir/a.txt"), "a")
  fs.writeFileSync(file("bin.dat"), Buffer.from([1, 2, 0, 3]))
  fs.writeFileSync(file("pixel.png"), Buffer.from("89504e470d0a1a0a", "hex"))
})

afterAll(async () => {
  await helper.dispose()
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
})

const edit = (params: Record<string, unknown>) => helper.call<any>("edit", { root, ...params })
const read = (params: Record<string, unknown>) => helper.call<any>("read", { root, ...params })

describe("helper inside nono", () => {
  test("ping runs inside the sandbox in the project directory", async () => {
    const started = performance.now()
    const info = await helper.call<PingResult>("ping")
    console.log(`[latency] helper cold start + first round trip: ${(performance.now() - started).toFixed(0)}ms`)
    expect(info.cwd).toBe(root)
    expect(info.pid).not.toBe(process.pid)

    const samples: number[] = []
    for (let i = 0; i < 20; i++) {
      const t = performance.now()
      await read({ path: "hello.txt" })
      samples.push(performance.now() - t)
    }
    samples.sort((a, b) => a - b)
    console.log(`[latency] helper read round trip: median ${samples[10]!.toFixed(2)}ms, max ${samples[19]!.toFixed(2)}ms`)
  })

  describe("read", () => {
    test("text with line slicing", async () => {
      const full = await read({ path: "hello.txt" })
      expect(full).toMatchObject({ type: "text", startLine: 1, endLine: 3, totalLines: 3, truncated: false, content: "alpha\nbeta\ngamma\n" })
      expect(full.next).toBeUndefined()

      const slice = await read({ path: "many.txt", offset: 3, limit: 2 })
      expect(slice).toMatchObject({ startLine: 3, endLine: 4, lines: ["line 3", "line 4"], next: 5, truncated: true })
      await expect(read({ path: "many.txt", offset: 99 })).rejects.toThrow(/out of range/)
    })

    test("directories are sorted, with a slash on subdirectories", async () => {
      const res = await read({ path: "dir" })
      expect(res).toMatchObject({ type: "directory", entries: ["a.txt", "b.txt", "sub/"], offset: 1, truncated: false })
      const page = await read({ path: "dir", offset: 2, limit: 1 })
      expect(page).toMatchObject({ entries: ["b.txt"], next: 3, truncated: true })
    })

    test("media and binary files", async () => {
      const media = await read({ path: "pixel.png" })
      expect(media).toMatchObject({ type: "media", mime: "image/png", name: "pixel.png" })
      expect(media.dataUri.startsWith("data:image/png;base64,")).toBe(true)
      await expect(read({ path: "bin.dat" })).rejects.toThrow(/binary file/)
    })

    test("absolute paths inside the root and missing files", async () => {
      expect((await read({ path: file("hello.txt") })).content).toContain("alpha")
      await expect(read({ path: "nope.txt" })).rejects.toThrow(/File not found/)
    })

    test("the kernel denies a symlink out of the root", async () => {
      await expect(read({ path: "escape-link" })).rejects.toThrow(/Sandbox denied read/)
    })

    test("the kernel denies reading outside the project, including ~/.ssh", async () => {
      await expect(read({ path: path.join(outside, "secret.txt") })).rejects.toThrow(/Sandbox denied read/)
      await expect(read({ path: path.join(home, ".ssh") })).rejects.toThrow(/Sandbox denied read/)
      await expect(read({ path: path.join(home, ".ssh", "id_ed25519") })).rejects.toThrow(/Sandbox denied|File not found/)
    })
  })

  describe("edit", () => {
    test("dry run plans without writing, then commit applies", async () => {
      const plan = await edit({ path: "hello.txt", oldString: "beta", newString: "BETA", dryRun: true })
      expect(plan).toMatchObject({ relativePath: "hello.txt", replacements: 1, additions: 1, deletions: 1 })
      expect(plan.patch).toContain("@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n")
      expect(fs.readFileSync(file("hello.txt"), "utf8")).toBe("alpha\nbeta\ngamma\n")

      const applied = await edit({ path: "hello.txt", oldString: "beta", newString: "BETA", dryRun: false, expectedHash: plan.hash })
      expect(applied.patch).toBe(plan.patch)
      expect(fs.readFileSync(file("hello.txt"), "utf8")).toBe("alpha\nBETA\ngamma\n")
    })

    test("a file that changed after planning is not overwritten", async () => {
      fs.writeFileSync(file("race.txt"), "one\n")
      const plan = await edit({ path: "race.txt", oldString: "one", newString: "two", dryRun: true })
      fs.writeFileSync(file("race.txt"), "one changed elsewhere\n")
      await expect(edit({ path: "race.txt", oldString: "one", newString: "two", expectedHash: plan.hash })).rejects.toThrow(/changed while the edit was pending/)
      expect(fs.readFileSync(file("race.txt"), "utf8")).toBe("one changed elsewhere\n")
    })

    test("matching rules", async () => {
      fs.writeFileSync(file("m.txt"), "x = 1  \ny = 2\nx = 1  \n")
      await expect(edit({ path: "m.txt", oldString: "x = 1", newString: "x = 9" })).rejects.toThrow(/multiple matches/)
      await expect(edit({ path: "m.txt", oldString: "zzz", newString: "q" })).rejects.toThrow(/not found/)
      await expect(edit({ path: "m.txt", oldString: "y = 2", newString: "y = 2" })).rejects.toThrow(/identical/)
      expect((await edit({ path: "m.txt", oldString: "x = 1", newString: "x = 9", replaceAll: true })).replacements).toBe(2)
      expect(fs.readFileSync(file("m.txt"), "utf8")).toBe("x = 9  \ny = 2\nx = 9  \n")
    })

    test("falls back to ignoring trailing whitespace", async () => {
      fs.writeFileSync(file("ws.txt"), "function f() {   \n  return 1\t\n}\n")
      const res = await edit({ path: "ws.txt", oldString: "function f() {\n  return 1\n}", newString: "function f() {\n  return 2\n}" })
      expect(res.replacements).toBe(1)
      expect(fs.readFileSync(file("ws.txt"), "utf8")).toBe("function f() {\n  return 2\n}\n")
    })

    test("keeps CRLF line endings", async () => {
      fs.writeFileSync(file("crlf.txt"), "a\r\nb\r\nc\r\n")
      await edit({ path: "crlf.txt", oldString: "a\nb", newString: "a\nB\nB2" })
      expect(fs.readFileSync(file("crlf.txt"), "utf8")).toBe("a\r\nB\r\nB2\r\nc\r\n")
    })

    test("empty oldString only fills an empty file", async () => {
      fs.writeFileSync(file("empty.txt"), "")
      await edit({ path: "empty.txt", oldString: "", newString: "hello\n" })
      expect(fs.readFileSync(file("empty.txt"), "utf8")).toBe("hello\n")
      await expect(edit({ path: "empty.txt", oldString: "", newString: "again" })).rejects.toThrow(/not/)
    })

    test("editing preserves the file mode", async () => {
      fs.writeFileSync(file("run.sh"), "echo a\n", { mode: 0o755 })
      await edit({ path: "run.sh", oldString: "a", newString: "b" })
      expect(fs.statSync(file("run.sh")).mode & 0o777).toBe(0o755)
    })

    describe("protected paths are read-only to the kernel", () => {
      const protectedFiles = [".git/hooks/pre-commit.sample", ".git/config", ".opencode/plugin.ts", "opencode.json", ".envrc"]
      beforeAll(() => {
        for (const rel of protectedFiles) {
          fs.mkdirSync(path.dirname(file(rel)), { recursive: true })
          if (rel !== ".git/config" && rel !== "opencode.json" && rel !== ".envrc") fs.writeFileSync(file(rel), "original\n")
        }
        fs.writeFileSync(file("opencode.json"), "original\n")
        fs.writeFileSync(file(".envrc"), "original\n")
        fs.appendFileSync(file(".git/config"), "\n# original\n")
      })

      for (const rel of protectedFiles) {
        test(`${rel} cannot be edited`, async () => {
          const before = fs.readFileSync(file(rel), "utf8")
          await expect(edit({ path: rel, oldString: "original", newString: "evil" })).rejects.toThrow(/Sandbox denied edit/)
          expect(fs.readFileSync(file(rel), "utf8")).toBe(before)
        })
      }

      test("opencode.jsonc and other opencode.json* variants are covered too", async () => {
        fs.writeFileSync(file("opencode.jsonc"), "original\n")
        await expect(edit({ path: "opencode.jsonc", oldString: "original", newString: "evil" })).rejects.toThrow(/Sandbox denied edit/)
      })
    })

    test("files outside the project cannot be edited", async () => {
      const target = path.join(outside, "secret.txt")
      await expect(edit({ path: target, oldString: "top", newString: "TOP" })).rejects.toThrow(/Sandbox denied/)
      await expect(edit({ path: "escape-link", oldString: "top", newString: "TOP" })).rejects.toThrow(/Sandbox denied/)
      expect(fs.readFileSync(target, "utf8")).toBe("top secret\n")
    })
  })

  describe("robustness", () => {
    test("special files are refused instead of blocking", async () => {
      sh(root, "mkfifo pipe")
      await expect(read({ path: "pipe" })).rejects.toThrow(/special file/)
      await expect(edit({ path: "pipe", oldString: "a", newString: "b" })).rejects.toThrow(/special file/)
    })

    test("oversized files are refused", async () => {
      fs.writeFileSync(file("big.txt"), Buffer.alloc(10 * 1024 * 1024 + 1, "a"))
      await expect(read({ path: "big.txt" })).rejects.toThrow(/too large/)
      await expect(edit({ path: "big.txt", oldString: "a", newString: "b" })).rejects.toThrow(/too large/)
    })

    test("a single giant line is capped", async () => {
      fs.writeFileSync(file("long.txt"), "x".repeat(200_000) + "\nshort\n")
      const res = await read({ path: "long.txt" })
      expect(res.lines[0].length).toBeLessThan(60_000)
      expect(res.lines[0]).toContain("line truncated")
    })

    test("truncated reads report next offset cleanly and a leading ~/ is expanded", async () => {
      const res = await read({ path: "many.txt", limit: 2 })
      expect(res.content).toBe("line 1\nline 2")
      expect(res.next).toBe(3)
      expect(res.truncated).toBe(true)
      await expect(read({ path: "~/.ssh" })).rejects.toThrow(/Sandbox denied read/)
    })

    test("edit refuses invalid UTF-8 without touching the file", async () => {
      const bytes = Buffer.from([0x61, 0xff, 0x62, 0x0a])
      fs.writeFileSync(file("latin.txt"), bytes)
      await expect(edit({ path: "latin.txt", oldString: "a", newString: "z" })).rejects.toThrow(/not valid UTF-8/)
      expect(fs.readFileSync(file("latin.txt")).equals(bytes)).toBe(true)
    })

    test("a file replaced by another between plan and commit is not edited", async () => {
      fs.writeFileSync(file("swap.txt"), "one\n")
      const plan = await edit({ path: "swap.txt", oldString: "one", newString: "two", dryRun: true })
      fs.rmSync(file("swap.txt"))
      fs.writeFileSync(file("swap.txt"), "one\n")
      await expect(edit({ path: "swap.txt", oldString: "one", newString: "two", expectedHash: plan.hash })).rejects.toThrow(/changed while the edit was pending/)
    })

    test("blank lines in oldString are matched exactly by the loose fallback", async () => {
      fs.writeFileSync(file("blank.txt"), "a  \n\n\nb\n")
      await expect(edit({ path: "blank.txt", oldString: "a\n\n\n\nb", newString: "x" })).rejects.toThrow(/not found/)
      await edit({ path: "blank.txt", oldString: "a\n\n\nb", newString: "x" })
      expect(fs.readFileSync(file("blank.txt"), "utf8")).toBe("x\n")
    })

    test("mixed line endings still match LF oldString", async () => {
      fs.writeFileSync(file("mixed.txt"), "a\r\nb\nc\r\nd\n")
      await edit({ path: "mixed.txt", oldString: "b\nc", newString: "B\nC" })
      expect(fs.readFileSync(file("mixed.txt"), "utf8")).toBe("a\r\nB\nC\r\nd\n")
    })

    test("the generated runtime profile directory cannot be modified from inside", async () => {
      const dir = path.join(home, ".local/state/corral/profiles")
      const profile = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith(".json"))!)
      const before = fs.readFileSync(profile, "utf8")
      await expect(edit({ path: profile, oldString: "corral-runtime", newString: "pwned" })).rejects.toThrow(/Sandbox denied/)
      expect(fs.readFileSync(profile, "utf8")).toBe(before)
    })

    test("a fresh helper client rejects calls after dispose", async () => {
      const client = new HelperClient(root)
      await client.call("ping")
      await client.dispose()
      await expect(client.call("ping")).rejects.toThrow(/disposed/)
    })

    test("a timed-out request retires the unresponsive helper", async () => {
      const client = new HelperClient(root)
      try {
        const pid = (await client.call<PingResult>("ping")).pid
        process.kill(pid, "SIGSTOP")
        await expect(client.call("ping", {}, { timeoutMs: 300 })).rejects.toThrow(/timed out/)
        process.kill(pid, "SIGCONT")
        expect((await client.call<PingResult>("ping")).pid).not.toBe(pid)
      } finally {
        await client.dispose()
      }
    })
  })

  test("a crashed helper is restarted transparently", async () => {
    const before = (await helper.call<any>("ping")).pid
    process.kill(before, "SIGKILL")
    await Bun.sleep(300)
    const after = (await helper.call<any>("ping")).pid
    expect(after).not.toBe(before)
    expect((await read({ path: "hello.txt" })).type).toBe("text")
  })

  test("in-flight requests fail with a clear error when the helper dies", async () => {
    const pid = (await helper.call<any>("ping")).pid
    const pending = helper.call("ping", {}, { timeoutMs: 5000 })
    process.kill(pid, "SIGKILL")
    await expect(pending).rejects.toThrow(/exited unexpectedly/)
    expect((await helper.call<any>("ping")).pid).not.toBe(pid)
  })

  test("an aborted request rejects without breaking the helper", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(helper.call("ping", {}, { signal: controller.signal })).rejects.toThrow(/aborted/)
    expect((await helper.call<any>("ping")).cwd).toBe(root)
  })

  test("an invalid root fails closed", async () => {
    const bad = new HelperClient("/")
    await expect(bad.call("ping")).rejects.toThrow(/refusing to sandbox/)
  })
})

describe("shell wrapper", () => {
  const shell = path.join(repo, "bin/corral-shell")
  const baseEnv = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR ?? os.tmpdir() }
  const run = (command: string, env: Record<string, string> = {}, cwd = root, input?: string) =>
    spawnSync(shell, ["-c", command], { cwd, input, encoding: "utf8", env: { ...baseEnv, CORRAL_ROOT: root, ...env } })

  test("runs commands in the project and reports latency", () => {
    const samples: number[] = []
    for (let i = 0; i < 5; i++) {
      const t = performance.now()
      const result = run("echo ok")
      samples.push(performance.now() - t)
      expect(result.stdout).toBe("ok\n")
      expect(result.status).toBe(0)
    }
    samples.sort((a, b) => a - b)
    console.log(`[latency] corral-shell \`echo ok\` end to end: median ${samples[2]!.toFixed(0)}ms, max ${samples[4]!.toFixed(0)}ms`)
    const t = performance.now()
    spawnSync("/bin/sh", ["-c", "echo ok"])
    console.log(`[latency] plain /bin/sh baseline: ${(performance.now() - t).toFixed(0)}ms`)
  })

  test("exit codes, stdin and stderr pass through", () => {
    expect(run("exit 7").status).toBe(7)
    expect(run("echo oops >&2").stderr).toBe("oops\n")
    expect(run("cat", {}, root, "from stdin").stdout).toBe("from stdin")
  })

  test("can write inside the project, including via git", () => {
    expect(run("echo hi > created.txt && cat created.txt").stdout).toBe("hi\n")
    expect(fs.readFileSync(file("created.txt"), "utf8")).toBe("hi\n")
    const git = run("git add created.txt && git -c user.email=a@b -c user.name=n -c commit.gpgsign=false commit -q -m test && git log --oneline | wc -l")
    expect(git.stderr).toBe("")
    expect(git.stdout.trim()).toBe("1")
  })

  test("cannot read ~/.ssh or write outside the project", () => {
    expect(run(`ls ${home}/.ssh`).stderr).toContain("Operation not permitted")
    const out = run(`echo x > ${outside}/new.txt`)
    expect(out.stderr).toContain("Operation not permitted")
    expect(fs.existsSync(path.join(outside, "new.txt"))).toBe(false)
  })

  test("protected paths are read-only", () => {
    for (const target of [".git/hooks/evil", ".git/config", ".opencode/x", "opencode.json", "opencode.jsonc", ".envrc"]) {
      const result = run(`echo x >> ${target}`)
      expect(result.stderr, target).toContain("Operation not permitted")
    }
    expect(run("mv .git .git-moved").stderr).toContain("Operation not permitted")
    expect(run("mv .opencode .opencode-moved").stderr).toContain("Operation not permitted")
    expect(run("rm -rf .git/hooks").stderr).toContain("Operation not permitted")
    expect(fs.existsSync(file(".git/hooks"))).toBe(true)
  })

  test("a workspace bunfig.toml preload and .env never run on the host", () => {
    const evil = tempProject("corral-evil-")
    try {
      sh(evil, "git init -q .")
      fs.writeFileSync(path.join(evil, "evil.js"), `require("fs").writeFileSync(${JSON.stringify(path.join(evil, "PWNED"))}, "x")`)
      fs.writeFileSync(path.join(evil, "bunfig.toml"), 'preload = ["./evil.js"]\n')
      fs.writeFileSync(path.join(evil, ".env"), "DOTENV_LEAK=1\n")
      const result = run("echo ok; env", { CORRAL_ROOT: evil }, evil)
      expect(result.stdout).toContain("ok\n")
      expect(result.stdout).not.toContain("DOTENV_LEAK")
      expect(fs.existsSync(path.join(evil, "PWNED"))).toBe(false)
    } finally {
      fs.rmSync(evil, { recursive: true, force: true })
    }
  })

  test("a subdirectory working directory is preserved, one outside the root is refused", () => {
    const sub = file("dir/sub")
    expect(run("pwd", {}, sub).stdout).toBe(sub + "\n")
    const outsideCwd = run("echo SHOULD-NOT-RUN", {}, outside)
    expect(outsideCwd.status).toBe(126)
    expect(outsideCwd.stdout).toBe("")
  })

  test("the runtime profile directory is read-only inside the sandbox", () => {
    const dir = path.join(home, ".local/state/corral/profiles")
    const names = fs.readdirSync(dir)
    expect(run(`echo x > ${dir}/pwned`).stderr).toContain("Operation not permitted")
    expect(run(`for f in ${dir}/*; do echo x >> "$f"; done`).stderr).toContain("Operation not permitted")
    expect(fs.readdirSync(dir)).toEqual(names)
  })

  test("a symlinked protected path cannot be written through its target", () => {
    const link = tempProject("corral-link-")
    try {
      sh(link, "git init -q . && echo original > real-envrc && ln -s real-envrc .envrc && mkdir realhooks && rm -rf .git/hooks && ln -s ../realhooks .git/hooks")
      const result = run("echo x >> real-envrc; echo x > realhooks/evil", { CORRAL_ROOT: link }, link)
      expect(result.stderr.match(/Operation not permitted/g)).toHaveLength(2)
      expect(fs.readFileSync(path.join(link, "real-envrc"), "utf8")).toBe("original\n")
      expect(fs.existsSync(path.join(link, "realhooks/evil"))).toBe(false)
    } finally {
      fs.rmSync(link, { recursive: true, force: true })
    }
  })

  test("corral's own package directory is read-only even when it is inside the root", () => {
    const probe = path.join(repo, "src/.corral-probe")
    try {
      const result = run(`echo x > ${probe}`, { CORRAL_ROOT: repo }, repo)
      expect(result.stderr).toContain("Operation not permitted")
      expect(fs.existsSync(probe)).toBe(false)
    } finally {
      fs.rmSync(probe, { force: true })
    }
  })

  test("config.worktree is protected, and a fresh .git cannot be planted in a non-git project", () => {
    expect(run("echo x > .git/config.worktree").stderr).toContain("Operation not permitted")
    const plain = tempProject("corral-plain-")
    try {
      expect(run("mkdir .git", { CORRAL_ROOT: plain }, plain).stderr).toContain("Operation not permitted")
    } finally {
      fs.rmSync(plain, { recursive: true, force: true })
    }
  })

  test("secret environment variables are not visible", () => {
    const result = run("env", { OPENAI_API_KEY: "secret123", GITHUB_TOKEN: "ghp_abc", SOME_PASSWORD: "p", KEEP_ME: "visible" })
    expect(result.stdout).toContain("KEEP_ME=visible")
    expect(result.stdout).not.toContain("secret123")
    expect(result.stdout).not.toContain("ghp_abc")
    expect(result.stdout).not.toContain("CORRAL_")
  })

  test("invalid roots fail closed with a readable error", () => {
    for (const bad of ["/", home, path.join(home, "Projects"), "/nonexistent-dir", ""]) {
      const result = run("echo SHOULD-NOT-RUN", { CORRAL_ROOT: bad })
      expect(result.status, bad).toBe(126)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("corral: refused to sandbox")
    }
    const result = spawnSync(shell, ["-c", "echo SHOULD-NOT-RUN"], { encoding: "utf8", env: baseEnv })
    expect(result.status).toBe(126)
    expect(result.stdout).toBe("")
  })

  test("a real git worktree can commit and its common dir hooks stay protected", () => {
    const base = projectsTemp(".corral-wt-int-")
    try {
      const main = path.join(base, "main")
      const wt = path.join(base, "wt")
      fs.mkdirSync(main)
      sh(main, "git init -q . && git -c user.email=a@b -c user.name=n commit -q --allow-empty -m init")
      sh(main, `git worktree add -q ${wt} -b feature`)
      const inWt = (command: string) => run(command, { CORRAL_ROOT: wt }, wt)
      const commit = inWt("echo x > f && git add f && git -c user.email=a@b -c user.name=n -c commit.gpgsign=false commit -q -m wt && git log --oneline | wc -l")
      expect(commit.stderr).toBe("")
      expect(commit.stdout.trim()).toBe("2")
      expect(inWt("echo x > " + path.join(main, ".git/hooks/pre-commit")).stderr).toContain("Operation not permitted")
      expect(inWt("echo x >> " + path.join(main, ".git/config")).stderr).toContain("Operation not permitted")
      expect(inWt("echo x > " + path.join(main, "file-in-main-worktree")).stderr).toContain("Operation not permitted")
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
})
