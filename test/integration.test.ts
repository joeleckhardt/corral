import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { HelperClient } from "../src/helper-client.ts"
import {
  addDirEntries,
  addEntries,
  configFile,
  forgetDirEntries,
  readLog,
  setMcpOverride,
  setOverride,
  setToolOverride,
  startApprovalServer,
  type ApprovalServer,
} from "../src/network.ts"
import { detectOnePasswordSigning, projectTempDir } from "../src/sandbox.ts"
import type { PingResult } from "../src/types.ts"
import { runSandboxedWebfetch } from "../src/webfetch.ts"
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
const write = (params: Record<string, unknown>) => helper.call<any>("write", { root, ...params })
const patch = (params: Record<string, unknown>) => helper.call<any>("patch", { root, ...params })
const globTool = (params: Record<string, unknown>) => helper.call<any>("glob", { root, ...params })
const grepTool = (params: Record<string, unknown>) => helper.call<any>("grep", { root, ...params })
const wrap = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")
/** Plans, then commits with the plan's hashes. */
const writeNow = async (params: Record<string, unknown>) => write({ ...params, dryRun: false, expectedHashes: (await write({ ...params, dryRun: true })).hashes })
const patchNow = async (patchText: string) => patch({ patchText, dryRun: false, expectedHashes: (await patch({ patchText, dryRun: true })).hashes })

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

  describe("glob", () => {
    test("finds matching files inside the project and respects limit", async () => {
      const res = await globTool({ pattern: "**/*.txt" })
      expect(res.entries.map((e: any) => e.path)).toContain("hello.txt")
      expect(res.entries.map((e: any) => e.path)).toContain("dir/a.txt")
      expect(res.truncated).toBe(false)

      const limited = await globTool({ pattern: "**/*.txt", limit: 1 })
      expect(limited.entries).toHaveLength(1)
      expect(limited.truncated).toBe(true)
    })

    test("the kernel denies globbing outside the project", async () => {
      await expect(globTool({ pattern: "*", path: outside })).rejects.toThrow(/Sandbox denied glob/)
      await expect(globTool({ pattern: "*", path: path.join(home, ".ssh") })).rejects.toThrow(/Sandbox denied glob/)
    })
  })

  describe("grep", () => {
    test("finds matches inside the project with include, caseSensitive, literal and limit", async () => {
      const res = await grepTool({ pattern: "alpha" })
      expect(res.matches).toHaveLength(1)
      expect(res.matches[0]).toMatchObject({ path: "hello.txt", line: 1 })
      expect(res.matches[0].text).toContain("alpha")
      expect(res.matches[0].submatches).toEqual([{ text: "alpha", start: 0, end: 5 }])

      const ci = await grepTool({ pattern: "ALPHA", caseSensitive: false })
      expect(ci.matches.map((m: any) => m.path)).toContain("hello.txt")

      const filtered = await grepTool({ pattern: "line", include: "many.txt", limit: 2 })
      expect(filtered.matches).toHaveLength(2)
      expect(filtered.truncated).toBe(true)
    })

    test("the kernel denies grepping outside the project or through symlinks", async () => {
      await expect(grepTool({ pattern: "secret", path: outside })).rejects.toThrow(/Sandbox denied grep/)
      await expect(grepTool({ pattern: "secret", path: path.join(outside, "secret.txt") })).rejects.toThrow(/Sandbox denied grep/)
      await expect(grepTool({ pattern: "secret", path: "escape-link" })).rejects.toThrow(/Sandbox denied grep/)
      const all = await grepTool({ pattern: "top secret" })
      expect(all.matches).toEqual([])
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

  describe("write", () => {
    test("dry run plans without writing, then commit creates the file and its parent directories", async () => {
      const plan = await write({ path: "new/deep/n.txt", content: "hi\n", dryRun: true })
      expect(plan.files).toMatchObject([{ relativePath: "new/deep/n.txt", status: "added", additions: 1, deletions: 0 }])
      expect(plan.hashes).toEqual({ [file("new/deep/n.txt")]: "absent" })
      expect(fs.existsSync(file("new"))).toBe(false)

      await write({ path: "new/deep/n.txt", content: "hi\n", dryRun: false, expectedHashes: plan.hashes })
      expect(fs.readFileSync(file("new/deep/n.txt"), "utf8")).toBe("hi\n")
    })

    test("overwriting keeps the inode and mode", async () => {
      fs.writeFileSync(file("w.sh"), "old\n", { mode: 0o755 })
      const inode = fs.statSync(file("w.sh")).ino
      const plan = await write({ path: "w.sh", content: "new\n", dryRun: true })
      expect(plan.files[0]).toMatchObject({ status: "modified", additions: 1, deletions: 1 })
      await writeNow({ path: "w.sh", content: "new\n" })
      expect(fs.readFileSync(file("w.sh"), "utf8")).toBe("new\n")
      expect(fs.statSync(file("w.sh")).ino).toBe(inode)
      expect(fs.statSync(file("w.sh")).mode & 0o777).toBe(0o755)
    })

    test("a shorter overwrite truncates", async () => {
      fs.writeFileSync(file("t.txt"), "long long long\n")
      await writeNow({ path: "t.txt", content: "s\n" })
      expect(fs.readFileSync(file("t.txt"), "utf8")).toBe("s\n")
    })

    test("a file that changed or appeared after planning is not overwritten", async () => {
      fs.writeFileSync(file("wrace.txt"), "one\n")
      const plan = await write({ path: "wrace.txt", content: "two\n", dryRun: true })
      fs.writeFileSync(file("wrace.txt"), "one changed\n")
      await expect(write({ path: "wrace.txt", content: "two\n", expectedHashes: plan.hashes })).rejects.toThrow(/changed while the write was pending/)
      expect(fs.readFileSync(file("wrace.txt"), "utf8")).toBe("one changed\n")

      const absent = await write({ path: "wnew.txt", content: "mine\n", dryRun: true })
      fs.writeFileSync(file("wnew.txt"), "theirs\n")
      await expect(write({ path: "wnew.txt", content: "mine\n", expectedHashes: absent.hashes })).rejects.toThrow(/changed while the write was pending/)
      expect(fs.readFileSync(file("wnew.txt"), "utf8")).toBe("theirs\n")
    })

    test("protected paths, symlinks out and paths outside the project are denied by the kernel", async () => {
      for (const rel of [".git/hooks/pre-commit", ".git/config", ".opencode/new.ts", "opencode.json", ".envrc"]) {
        await expect(writeNow({ path: rel, content: "evil\n" }), rel).rejects.toThrow(/Sandbox denied/)
      }
      expect(fs.readFileSync(file(".envrc"), "utf8")).not.toBe("evil\n")
      await expect(writeNow({ path: path.join(outside, "new.txt"), content: "x" })).rejects.toThrow(/Sandbox denied/)
      await expect(writeNow({ path: path.join(outside, "secret.txt"), content: "x" })).rejects.toThrow(/Sandbox denied/)
      await expect(writeNow({ path: "escape-link", content: "x" })).rejects.toThrow(/Sandbox denied/)
      expect(fs.existsSync(path.join(outside, "new.txt"))).toBe(false)
      expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("top secret\n")
    })

    test("special files, directories and invalid UTF-8 are refused", async () => {
      sh(root, "mkfifo wpipe")
      await expect(write({ path: "wpipe", content: "x", dryRun: true })).rejects.toThrow(/special file/)
      await expect(write({ path: "dir", content: "x", dryRun: true })).rejects.toThrow(/special file/)
      fs.writeFileSync(file("wlatin.txt"), Buffer.from([0x61, 0xff, 0x0a]))
      await expect(write({ path: "wlatin.txt", content: "x", dryRun: true })).rejects.toThrow(/not valid UTF-8/)
      await expect(write({ path: "wbig.txt", content: "a".repeat(10 * 1024 * 1024 + 1), dryRun: true })).rejects.toThrow(/too large/)
    })
  })

  describe("patch", () => {
    test("a multi-file patch plans, then adds, updates, moves and deletes", async () => {
      fs.writeFileSync(file("pa.txt"), "a\nb\nc\n")
      fs.writeFileSync(file("pdel.txt"), "bye\n")
      fs.writeFileSync(file("pmv.txt"), "m1\nm2\n")
      const text = wrap(
        "*** Add File: pnew/added.txt",
        "+added",
        "*** Update File: pa.txt",
        "@@",
        " a",
        "-b",
        "+B",
        "*** Delete File: pdel.txt",
        "*** Update File: pmv.txt",
        "*** Move to: pmoved.txt",
        "-m2",
        "+M2",
      )
      const plan = await patch({ patchText: text, dryRun: true })
      expect(plan.paths).toEqual(["pnew/added.txt", "pa.txt", "pdel.txt", "pmv.txt", "pmoved.txt"].map(file))
      expect(plan.files.map((f: any) => [f.relativePath, f.status, f.additions, f.deletions])).toEqual([
        ["pnew/added.txt", "added", 1, 0],
        ["pa.txt", "modified", 1, 1],
        ["pdel.txt", "deleted", 0, 1],
        ["pmoved.txt", "modified", 1, 1],
      ])
      expect(fs.existsSync(file("pnew"))).toBe(false)
      expect(fs.existsSync(file("pmoved.txt"))).toBe(false)

      await patch({ patchText: text, dryRun: false, expectedHashes: plan.hashes })
      expect(fs.readFileSync(file("pnew/added.txt"), "utf8")).toBe("added\n")
      expect(fs.readFileSync(file("pa.txt"), "utf8")).toBe("a\nB\nc\n")
      expect(fs.existsSync(file("pdel.txt"))).toBe(false)
      expect(fs.existsSync(file("pmv.txt"))).toBe(false)
      expect(fs.readFileSync(file("pmoved.txt"), "utf8")).toBe("m1\nM2\n")
    })

    test("updating keeps the inode and mode, and Add File overwrites an existing file", async () => {
      fs.writeFileSync(file("pexec.sh"), "echo a\n", { mode: 0o755 })
      const inode = fs.statSync(file("pexec.sh")).ino
      fs.writeFileSync(file("padd.txt"), "old\n")
      await patchNow(wrap("*** Update File: pexec.sh", "-echo a", "+echo b", "*** Add File: padd.txt", "+fresh"))
      expect(fs.readFileSync(file("pexec.sh"), "utf8")).toBe("echo b\n")
      expect(fs.statSync(file("pexec.sh")).ino).toBe(inode)
      expect(fs.statSync(file("pexec.sh")).mode & 0o777).toBe(0o755)
      expect(fs.readFileSync(file("padd.txt"), "utf8")).toBe("fresh\n")
    })

    test("a move keeps the inode and mode, handles a case-only rename and replaces an existing destination", async () => {
      fs.writeFileSync(file("move.txt"), "one\n", { mode: 0o755 })
      const inode = fs.statSync(file("move.txt")).ino
      await patchNow(wrap("*** Update File: move.txt", "*** Move to: MOVE.txt", "-one", "+two"))
      expect(fs.readdirSync(root)).toContain("MOVE.txt")
      expect(fs.readdirSync(root)).not.toContain("move.txt")
      expect(fs.readFileSync(file("MOVE.txt"), "utf8")).toBe("two\n")
      expect(fs.statSync(file("MOVE.txt")).ino).toBe(inode)
      expect(fs.statSync(file("MOVE.txt")).mode & 0o777).toBe(0o755)

      fs.writeFileSync(file("mvsrc.txt"), "new\n")
      fs.writeFileSync(file("mvdst.txt"), "old destination\n")
      const text = wrap("*** Update File: mvsrc.txt", "*** Move to: mvdst.txt", "+more")
      const plan = await patch({ patchText: text, dryRun: true })
      expect(plan.files).toMatchObject([{ relativePath: "mvdst.txt", status: "modified" }])
      expect(plan.files[0].patch).toContain("-old destination\n")
      expect(plan.hashes[file("mvdst.txt")]).not.toBe("absent")
      await patch({ patchText: text, dryRun: false, expectedHashes: plan.hashes })
      expect(fs.existsSync(file("mvsrc.txt"))).toBe(false)
      expect(fs.readFileSync(file("mvdst.txt"), "utf8")).toBe("new\nmore\n")
    })

    test("a move destination that changed after planning is not replaced", async () => {
      fs.writeFileSync(file("mvs2.txt"), "s\n")
      const text = wrap("*** Update File: mvs2.txt", "*** Move to: mvd2.txt", "+x")
      const plan = await patch({ patchText: text, dryRun: true })
      expect(plan.hashes[file("mvd2.txt")]).toBe("absent")
      fs.writeFileSync(file("mvd2.txt"), "appeared\n")
      await expect(patch({ patchText: text, expectedHashes: plan.hashes })).rejects.toThrow(/mvd2.txt changed while the patch was pending/)
      expect(fs.readFileSync(file("mvd2.txt"), "utf8")).toBe("appeared\n")
      expect(fs.readFileSync(file("mvs2.txt"), "utf8")).toBe("s\n")
    })

    test("a UTF-8 BOM survives patch, write and edit", async () => {
      const bom = Buffer.from([0xef, 0xbb, 0xbf])
      fs.writeFileSync(file("bom.txt"), Buffer.concat([bom, Buffer.from("a\nb\n")]))
      await patchNow(wrap("*** Update File: bom.txt", "-a", "+A"))
      expect(fs.readFileSync(file("bom.txt")).subarray(0, 3)).toEqual(bom)
      expect(fs.readFileSync(file("bom.txt"), "utf8")).toBe("\uFEFFA\nb\n")
      await edit({ path: "bom.txt", oldString: "b", newString: "B" })
      expect(fs.readFileSync(file("bom.txt")).subarray(0, 3)).toEqual(bom)
      expect(fs.readFileSync(file("bom.txt"), "utf8")).toBe("\uFEFFA\nB\n")
    })

    test("a file with several hard links is not modified, deleted or moved", async () => {
      fs.writeFileSync(path.join(outside, "linked.txt"), "shared\n")
      fs.linkSync(path.join(outside, "linked.txt"), file("linked.txt"))
      await expect(writeNow({ path: "linked.txt", content: "x\n" })).rejects.toThrow(/multiple hard links/)
      await expect(patchNow(wrap("*** Update File: linked.txt", "-shared", "+x"))).rejects.toThrow(/multiple hard links/)
      await expect(patchNow(wrap("*** Delete File: linked.txt"))).rejects.toThrow(/multiple hard links/)
      await expect(patchNow(wrap("*** Update File: linked.txt", "*** Move to: moved-link.txt"))).rejects.toThrow(/multiple hard links/)
      await expect(edit({ path: "linked.txt", oldString: "shared", newString: "x" })).rejects.toThrow(/multiple hard links/)
      expect(fs.readFileSync(path.join(outside, "linked.txt"), "utf8")).toBe("shared\n")
      expect(fs.readFileSync(file("linked.txt"), "utf8")).toBe("shared\n")
      expect(fs.existsSync(file("moved-link.txt"))).toBe(false)
    })

    test("one stale hash fails the whole patch and writes nothing", async () => {
      fs.writeFileSync(file("ps1.txt"), "one\n")
      fs.writeFileSync(file("ps2.txt"), "two\n")
      const text = wrap("*** Update File: ps1.txt", "-one", "+ONE", "*** Update File: ps2.txt", "-two", "+TWO", "*** Add File: ps3.txt", "+three")
      const plan = await patch({ patchText: text, dryRun: true })
      fs.writeFileSync(file("ps2.txt"), "two changed\n")
      await expect(patch({ patchText: text, expectedHashes: plan.hashes })).rejects.toThrow(/ps2.txt changed while the patch was pending/)
      expect(fs.readFileSync(file("ps1.txt"), "utf8")).toBe("one\n")
      expect(fs.readFileSync(file("ps2.txt"), "utf8")).toBe("two changed\n")
      expect(fs.existsSync(file("ps3.txt"))).toBe(false)
    })

    test("verification errors surface before anything is written", async () => {
      fs.writeFileSync(file("pv.txt"), "x\n")
      await expect(patch({ patchText: wrap("*** Add File: pv-new.txt", "+a", "*** Update File: pv.txt", "-nomatch", "+y"), dryRun: true })).rejects.toThrow(
        "patch verification failed: Failed to find expected lines in pv.txt:\nnomatch",
      )
      await expect(patch({ patchText: "oops", dryRun: true })).rejects.toThrow("patch verification failed: The first line of the patch must be '*** Begin Patch'")
      await expect(patch({ patchText: wrap("*** Delete File: missing.txt"), dryRun: true })).rejects.toThrow(/patch verification failed/)
      await expect(patch({ patchText: wrap("*** Delete File: pv.txt", "*** Add File: pv.txt", "+x"), dryRun: true })).rejects.toThrow(/touched more than once/)
      expect(fs.existsSync(file("pv-new.txt"))).toBe(false)
    })

    test("protected paths and paths outside the project are denied by the kernel", async () => {
      fs.writeFileSync(file("pok.txt"), "ok\n")
      const denied = [
        wrap("*** Update File: pok.txt", "-ok", "+changed", "*** Add File: .envrc", "+evil"),
        wrap("*** Add File: .git/hooks/pre-commit", "+evil"),
        wrap("*** Add File: " + path.join(outside, "new.txt"), "+evil"),
        wrap("*** Delete File: " + path.join(outside, "secret.txt")),
      ]
      for (const text of denied) await expect(patchNow(text)).rejects.toThrow(/Sandbox denied/)
      expect(fs.readFileSync(file("pok.txt"), "utf8")).toBe("ok\n")
      expect(fs.readFileSync(file(".envrc"), "utf8")).not.toBe("evil\n")
      expect(fs.existsSync(path.join(outside, "new.txt"))).toBe(false)
      expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("top secret\n")
    })

    test("rolls back earlier adds, updates, deletes and moves when a later file is denied during commit", async () => {
      fs.writeFileSync(file("rb-upd.txt"), "orig\n", { mode: 0o755 })
      const updInode = fs.statSync(file("rb-upd.txt")).ino
      fs.writeFileSync(file("rb-del.txt"), "keep me\n", { mode: 0o750 })
      fs.writeFileSync(file("rb-mv-src.txt"), "src\n", { mode: 0o755 })
      fs.writeFileSync(file("rb-mv-dst.txt"), "old dst\n", { mode: 0o640 })
      fs.writeFileSync(file("rb-case.txt"), "case\n")
      const mvInode = fs.statSync(file("rb-mv-src.txt")).ino
      const text = wrap(
        "*** Add File: rb-new/sub/added.txt",
        "+fresh",
        "*** Update File: rb-upd.txt",
        "-orig",
        "+changed",
        "*** Delete File: rb-del.txt",
        "*** Update File: rb-mv-src.txt",
        "*** Move to: rb-mv-dst.txt",
        "-src",
        "+SRC",
        "*** Update File: rb-case.txt",
        "*** Move to: RB-CASE.txt",
        "-case",
        "+CASE",
        // Not opened writable during plan (absent), so the kernel denies it only during commit.
        "*** Add File: .git/hooks/rb-denied",
        "+evil",
      )
      await expect(patchNow(text)).rejects.toThrow(/Sandbox denied/)

      expect(fs.existsSync(file("rb-new"))).toBe(false)
      expect(fs.readFileSync(file("rb-upd.txt"), "utf8")).toBe("orig\n")
      expect(fs.statSync(file("rb-upd.txt")).ino).toBe(updInode)
      expect(fs.statSync(file("rb-upd.txt")).mode & 0o777).toBe(0o755)
      expect(fs.readFileSync(file("rb-del.txt"), "utf8")).toBe("keep me\n")
      expect(fs.statSync(file("rb-del.txt")).mode & 0o777).toBe(0o750)
      expect(fs.readFileSync(file("rb-mv-src.txt"), "utf8")).toBe("src\n")
      expect(fs.statSync(file("rb-mv-src.txt")).ino).toBe(mvInode)
      expect(fs.statSync(file("rb-mv-src.txt")).mode & 0o777).toBe(0o755)
      expect(fs.readFileSync(file("rb-mv-dst.txt"), "utf8")).toBe("old dst\n")
      expect(fs.statSync(file("rb-mv-dst.txt")).mode & 0o777).toBe(0o640)
      expect(fs.readdirSync(root)).toContain("rb-case.txt")
      expect(fs.readdirSync(root)).not.toContain("RB-CASE.txt")
      expect(fs.readFileSync(file("rb-case.txt"), "utf8")).toBe("case\n")
      expect(fs.existsSync(file(".git/hooks/rb-denied"))).toBe(false)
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

  test("the helper's profile blocks all network", async () => {
    await helper.call("ping")
    const args = spawnSync("ps", ["-o", "command=", "-p", String(helper.pid)], { encoding: "utf8" }).stdout
    const profile = /--profile (\S+)/.exec(args)![1]!
    expect(JSON.parse(fs.readFileSync(profile, "utf8")).network).toEqual({ block: true })
  })

  test("an invalid root fails closed", async () => {
    const bad = new HelperClient("/")
    await expect(bad.call("ping")).rejects.toThrow(/refusing to sandbox/)
  })
})

describe("shell wrapper", () => {
  const shell = path.join(repo, "bin/corral-shell")
  // Outside every sandbox-writable location, as nono requires for the approval socket.
  const xdg = projectsTemp(".corral-xdg-")
  const xdgEnv = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_STATE_HOME: path.join(xdg, "state") }
  const baseEnv = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR ?? os.tmpdir(), ...xdgEnv }
  const saved = { config: process.env.XDG_CONFIG_HOME, state: process.env.XDG_STATE_HOME }
  beforeAll(() => Object.assign(process.env, xdgEnv))
  afterAll(() => {
    for (const [name, value] of [["XDG_CONFIG_HOME", saved.config], ["XDG_STATE_HOME", saved.state]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    fs.rmSync(xdg, { recursive: true, force: true })
  })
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
    expect(run(`ls ${home}/Library/Preferences`).stderr).toContain("Operation not permitted")
    expect(run(`echo x > ${home}/.cache/.corral-probe`).stderr).toContain("Operation not permitted")
    expect(run(`echo x > ${home}/Library/Caches/.corral-probe`).stderr).toContain("Operation not permitted")
    const out = run(`echo x > ${outside}/new.txt`)
    expect(out.stderr).toContain("Operation not permitted")
    expect(fs.existsSync(path.join(outside, "new.txt"))).toBe(false)
  })

  test("TMPDIR is a private per-project directory and the host temp directories are denied", () => {
    const secret = `/tmp/corral-int-secret-${process.pid}`
    fs.writeFileSync(secret, "secret")
    try {
      const result = run(`echo "$TMPDIR"; echo ok > "$TMPDIR/x"; cat "$TMPDIR/x"; echo x > /tmp/corral-int-w; cat ${secret}; echo hi > /dev/null`)
      const [tmpDir, written] = result.stdout.split("\n")
      expect(tmpDir).toBe(projectTempDir(root))
      expect(written).toBe("ok")
      expect(result.stderr.match(/Operation not permitted/g)?.length).toBe(2)
      expect(fs.existsSync("/tmp/corral-int-w")).toBe(false)
    } finally {
      fs.rmSync(secret, { force: true })
    }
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

  test("protected paths stay read-only under alternate casing on case-insensitive APFS", () => {
    for (const target of [".ENVRC", ".Git/config", ".Git/hooks/evil", "OpenCode.json", ".OpenCode/x"]) {
      const result = run(`echo x >> ${target}`)
      expect(result.stderr, target).toContain("Operation not permitted")
    }
    expect(run("mv .Git .git-moved").stderr).toContain("Operation not permitted")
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

  test("1Password SSH commit signing works through nono command mediation without exposing the agent socket", () => {
    const signing = detectOnePasswordSigning()
    if (!signing) return
    const repoDir = tempProject("corral-opsign-")
    try {
      sh(repoDir, "git init -q .")
      const commit = run(
        "git -c user.email=a@b -c user.name=n -c commit.gpgsign=true commit --allow-empty -m 'signed via 1password'",
        { CORRAL_ROOT: repoDir },
        repoDir,
      )
      expect(commit.status).toBe(0)
      const verify = run("git verify-commit HEAD", { CORRAL_ROOT: repoDir }, repoDir)
      expect(verify.status).toBe(0)
      // Non-git namespaces are blocked by op-ssh-sign's invocation_policy.
      const badNs = run("op-ssh-sign -Y sign -n ssh -f /dev/null", { CORRAL_ROOT: repoDir }, repoDir)
      expect(badNs.status).not.toBe(0)
      expect(badNs.stderr).toContain("command policy denied")
      // Direct access to the 1Password agent socket from the shell remains denied.
      const direct = run(
        `/usr/bin/python3 -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' ${JSON.stringify(signing.socket)}`,
        { CORRAL_ROOT: repoDir },
        repoDir,
      )
      expect(direct.status).not.toBe(0)
      expect(direct.stderr).toContain("Operation not permitted")
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true })
    }
  })

  describe("network", () => {
    let approval: ApprovalServer
    beforeAll(async () => {
      approval = await startApprovalServer({ root })
    })
    afterAll(async () => {
      await approval.close()
      fs.rmSync(path.join(xdg, "state"), { recursive: true, force: true })
    })
    beforeEach(() => fs.rmSync(path.join(xdg, "state/corral/policy.json"), { force: true }))

    // spawnSync would block the approval server and the test's own HTTP server.
    const runAsync = (command: string, env: Record<string, string> = {}) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(shell, ["-c", command], { cwd: root, env: { ...baseEnv, CORRAL_ROOT: root, CORRAL_APPROVAL_SOCKET: approval.socket, ...env } })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (chunk) => (stdout += chunk))
        child.stderr.on("data", (chunk) => (stderr += chunk))
        child.on("close", (status) => resolve({ status, stdout, stderr }))
      })
    const logged = () => readLog(100).map((line) => JSON.parse(line))

    test("an unknown host is allowed and logged, or denied and logged, depending on the policy", async () => {
      const before = logged().length
      await runAsync("curl -s -m 10 https://allowed.invalid")
      setOverride("unknown", "deny")
      await runAsync("curl -s -m 10 https://denied.invalid")
      const entries = logged().slice(before)
      expect(entries).toContainEqual(expect.objectContaining({ host: "allowed.invalid", decision: "allow_session", mode: "allow", root }))
      expect(entries).toContainEqual(expect.objectContaining({ host: "denied.invalid", decision: "deny", mode: "deny", root }))
    })

    test("a deny-listed host never reaches the approval server, and an allow-listed one neither", async () => {
      addEntries("deny", ["blocked.invalid"])
      addEntries("allow", ["listed.invalid"])
      await runAsync("curl -s -m 10 https://blocked.invalid; curl -s -m 10 https://listed.invalid")
      expect(logged().map((entry) => entry.host)).not.toContain("blocked.invalid")
      expect(logged().map((entry) => entry.host)).not.toContain("listed.invalid")
    })

    test("localhost is reachable only when the policy says so", async () => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("from-host") })
      try {
        const url = `http://127.0.0.1:${server.port}`
        expect((await runAsync(`curl -s -m 10 ${url}`)).stdout).toBe("from-host")
        setOverride("localhost", false)
        expect((await runAsync(`curl -s -m 10 ${url}`)).stdout).toBe("")
      } finally {
        await server.stop(true)
      }
    })

    test("with localhost off, the proxy refuses loopback too and logs the denial", async () => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("from-host") })
      try {
        const url = `http://127.0.0.1:${server.port}`
        setOverride("localhost", false)
        const before = logged().length
        const result = await runAsync(`curl -s -m 10 --noproxy '' -w '%{http_code}' ${url}; curl -s -m 10 --noproxy '' -w '%{http_code}' http://127.0.0.2:${server.port}`)
        // 127.0.0.1 is refused by nono's deny list, 127.0.0.2 only by the approval server.
        expect(result.stdout).toBe("403403")
        expect(logged().slice(before)).toEqual([expect.objectContaining({ host: "127.0.0.2", decision: "deny", mode: "localhost" })])
      } finally {
        await server.stop(true)
      }
    })

    test("the deny-only fallback blocks the internet, and keeps localhost when allowed", async () => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("from-host") })
      try {
        fs.mkdirSync(path.dirname(configFile()), { recursive: true })
        fs.writeFileSync(configFile(), JSON.stringify({ preset: "none", unknown: "deny", deny: ["blocked.invalid"] }))
        const env = { CORRAL_APPROVAL_SOCKET: "" }
        const run = (command: string) => runAsync(command, env)
        expect((await run(`curl -s -m 10 -o /dev/null -w '%{http_code}' https://example.com; echo; curl -s -m 10 http://127.0.0.1:${server.port}`)).stdout).toBe("000\nfrom-host")
      } finally {
        fs.rmSync(configFile(), { force: true })
        await server.stop(true)
      }
    })

    test("NONO_* variables from the session do not lift the policy", async () => {
      fs.mkdirSync(path.dirname(configFile()), { recursive: true })
      fs.writeFileSync(configFile(), JSON.stringify({ preset: "none", unknown: "deny", localhost: false }))
      try {
        const result = await runAsync("curl -s -m 10 -o /dev/null -w '%{http_code}' https://example.com", { NONO_ALLOW_NET: "1", CORRAL_APPROVAL_SOCKET: "" })
        expect(result.stdout).toBe("000")
      } finally {
        fs.rmSync(configFile(), { force: true })
      }
    })

    test("an invalid policy file makes the command refuse to run", async () => {
      fs.mkdirSync(path.dirname(configFile()), { recursive: true })
      fs.writeFileSync(configFile(), '{ "unknown": "sometimes" }')
      try {
        const result = await runAsync("echo SHOULD-NOT-RUN")
        expect(result.status).toBe(126)
        expect(result.stdout).toBe("")
        expect(result.stderr).toContain(configFile())
      } finally {
        fs.rmSync(configFile())
      }
    })

    test("the sandbox cannot write the overrides file", async () => {
      setOverride("unknown", "allow")
      const result = await runAsync(`echo '{}' > ${path.join(xdg, "state/corral/policy.json")}`)
      expect(result.stderr).toContain("Operation not permitted")
      expect(fs.readFileSync(path.join(xdg, "state/corral/policy.json"), "utf8")).toContain("allow")
    })

    test("webfetch enforces the network policy and localhost setting inside nono", async () => {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("<html><body><h1>Hi</h1><p>World</p></body></html>", { headers: { "content-type": "text/html" } }),
      })
      try {
        const url = `http://127.0.0.1:${server.port}/page`
        const ok = await runSandboxedWebfetch({ root, request: { url, format: "markdown" }, approvalSocket: approval.socket })
        expect(ok.contentType).toBe("text/html")
        expect(ok.output).toBe("# Hi\n\nWorld")

        setOverride("localhost", false)
        await expect(runSandboxedWebfetch({ root, request: { url, format: "text" }, approvalSocket: approval.socket })).rejects.toThrow()

        setOverride("localhost", true)
        setOverride("unknown", "deny")
        const before = logged().length
        await expect(
          runSandboxedWebfetch({ root, request: { url: "https://webfetch-denied.invalid", format: "text", timeout: 5 }, approvalSocket: approval.socket }),
        ).rejects.toThrow()
        expect(logged().slice(before)).toContainEqual(expect.objectContaining({ host: "webfetch-denied.invalid", decision: "deny", mode: "deny" }))
      } finally {
        await server.stop(true)
      }
    })

    test("extra readDirs/writeDirs grant access in shell and auto-restart the file helper", async () => {
      const extraRo = projectsTemp(".corral-ro-")
      const extraRw = projectsTemp(".corral-rw-")
      fs.writeFileSync(path.join(extraRo, "info.txt"), "readonly-data\n")
      fs.writeFileSync(path.join(extraRw, "edit.txt"), "before\n")
      const localHelper = new HelperClient(root)
      try {
        await expect(localHelper.call("read", { root, path: path.join(extraRo, "info.txt") })).rejects.toThrow(/Sandbox denied/)
        const pidBefore = localHelper.pid

        addDirEntries("readDirs", [extraRo], root)
        addDirEntries("writeDirs", [extraRw], root)

        expect((await runAsync(`cat ${path.join(extraRo, "info.txt")}`)).stdout).toBe("readonly-data\n")
        expect((await runAsync(`echo bad >> ${path.join(extraRo, "info.txt")}`)).stderr).toContain("Operation not permitted")
        expect((await runAsync(`echo after > ${path.join(extraRw, "edit.txt")} && cat ${path.join(extraRw, "edit.txt")}`)).stdout).toBe("after\n")

        // HelperClient detects the changed profile and restarts automatically.
        const readRes = await localHelper.call<any>("read", { root, path: path.join(extraRo, "info.txt") })
        expect(readRes.content).toBe("readonly-data\n")
        expect(localHelper.pid).not.toBe(pidBefore)
      } finally {
        forgetDirEntries([extraRo, extraRw], root)
        await localHelper.dispose()
        fs.rmSync(extraRo, { recursive: true, force: true })
        fs.rmSync(extraRw, { recursive: true, force: true })
      }
    })

    test("CLI tool mediation supports ask (allow/deny via approval server) and deny", async () => {
      const asked: Array<{ command?: string; args?: string[] }> = []
      let nextAnswer: "allow_once" | "deny" = "allow_once"
      const cmdApproval = await startApprovalServer({
        root,
        ask: async (req) => {
          asked.push({ command: req.command, args: req.args })
          return nextAnswer
        },
      })
      const runWith = (command: string) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(shell, ["-c", command], {
            cwd: root,
            env: { ...baseEnv, CORRAL_ROOT: root, CORRAL_APPROVAL_SOCKET: cmdApproval.socket },
          })
          let stdout = ""
          let stderr = ""
          child.stdout.on("data", (chunk) => (stdout += chunk))
          child.stderr.on("data", (chunk) => (stderr += chunk))
          child.on("close", (status) => resolve({ status, stdout, stderr }))
        })
      try {
        setToolOverride("uname", "ask", root)
        const allowed = await runWith("uname -s")
        expect(allowed.status).toBe(0)
        expect(allowed.stdout.trim()).toBe("Darwin")
        expect(asked[0]).toMatchObject({ command: "uname", args: ["uname", "-s"] })

        nextAnswer = "deny"
        const denied = await runWith("uname -s")
        expect(denied.status).not.toBe(0)

        setToolOverride("uname", "deny", root)
        const hardDenied = await runWith("uname -s")
        expect(hardDenied.status).not.toBe(0)
      } finally {
        setToolOverride("uname", null, root)
        await cmdApproval.close()
      }
    })

    test("mediated CLI tools refuse denied arguments in every mode and still run otherwise", async () => {
      try {
        setToolOverride("gh", "allow", root)
        const bin = path.join(xdg, "bin")
        fs.mkdirSync(bin, { recursive: true })
        fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho gh-ran \"$@\"\n", { mode: 0o755 })
        const env = { PATH: `${bin}:${baseEnv.PATH}` }
        const run = (command: string) => runAsync(command, env)
        const ok = await run("gh pr list")
        expect(ok.stdout).toBe("gh-ran pr list\n")
        for (const denied of ["gh auth token", "gh --hostname x auth token", "gh auth status --show-token"]) {
          const result = await run(denied)
          expect(result.status, denied).not.toBe(0)
          expect(result.stdout, denied).toBe("")
          expect(result.stderr, denied).toContain("Credential export is blocked")
        }
      } finally {
        setToolOverride("gh", null, root)
      }
    })

    test("mediated CLI tools cannot write protected paths", async () => {
      try {
        setToolOverride("touch", "allow", root)
        const result = await runAsync("touch .git/hooks/evil .opencode/evil .envrc; touch ok.txt")
        expect(result.stderr).toContain("Operation not permitted")
        expect(fs.existsSync(file(".git/hooks/evil"))).toBe(false)
        expect(fs.existsSync(file(".opencode/evil"))).toBe(false)
        expect(fs.existsSync(file("ok.txt"))).toBe(true)
      } finally {
        setToolOverride("touch", null, root)
        fs.rmSync(file("ok.txt"), { force: true })
      }
    })

    test("mediated CLI tools respect session deny_domain instead of bypassing the proxy", async () => {
      try {
        addEntries("deny", ["example.com"], false, root)
        setToolOverride("curl", "allow", root)
        const res = await runAsync('curl -s -m 5 -o /dev/null -w "%{http_code}" https://example.com')
        expect(res.stdout).toBe("000")
      } finally {
        setToolOverride("curl", null, root)
      }
    })
  })
})

describe("mcp wrapper", () => {
  const corral = path.join(repo, "bin/corral")
  const xdg = projectsTemp(".corral-xdg-")
  const xdgEnv = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_STATE_HOME: path.join(xdg, "state") }
  const baseEnv = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR ?? os.tmpdir(), ...xdgEnv }
  const saved = { config: process.env.XDG_CONFIG_HOME, state: process.env.XDG_STATE_HOME }
  beforeAll(() => Object.assign(process.env, xdgEnv))
  afterAll(() => {
    for (const [name, value] of [["XDG_CONFIG_HOME", saved.config], ["XDG_STATE_HOME", saved.state]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    fs.rmSync(xdg, { recursive: true, force: true })
  })
  beforeEach(() => fs.rmSync(path.join(xdg, "state/corral/policy.json"), { force: true }))

  const wrap = (command: string, env: Record<string, string> = {}, name = "srv") =>
    spawnSync(corral, ["mcp-wrap", "--", "/bin/sh", "-c", command], {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv, CORRAL_ROOT: root, CORRAL_MCP_NAME: name, ...env },
    })

  test("sandbox is the default: the server runs in the project, cannot write elsewhere, and keeps stdio and exit codes", () => {
    const ok = wrap("pwd; echo hi > mcp-made.txt; cat")
    expect(ok.status).toBe(0)
    expect(ok.stdout).toBe(root + "\n")
    expect(fs.readFileSync(file("mcp-made.txt"), "utf8")).toBe("hi\n")
    fs.rmSync(file("mcp-made.txt"))
    expect(wrap("exit 7").status).toBe(7)
    expect(spawnSync(corral, ["mcp-wrap", "--", "/bin/cat"], { cwd: root, input: "from stdin", encoding: "utf8", env: { ...baseEnv, CORRAL_ROOT: root, CORRAL_MCP_NAME: "srv" } }).stdout).toBe("from stdin")

    const out = wrap(`echo x > ${outside}/mcp.txt; ls ${home}/.ssh`)
    expect(out.stderr).toContain("Operation not permitted")
    expect(fs.existsSync(path.join(outside, "mcp.txt"))).toBe(false)
    expect(wrap("echo x >> .envrc").stderr).toContain("Operation not permitted")
  })

  test("host secrets and corral's variables are scrubbed, explicitly configured ones are kept", () => {
    const result = wrap("env", {
      OPENAI_API_KEY: "host-secret",
      MY_SERVICE_TOKEN: "host-token",
      GITHUB_TOKEN: "configured",
      PLAIN: "1",
      CORRAL_MCP_KEEP_ENV: "GITHUB_TOKEN,PLAIN",
    })
    expect(result.stdout).toContain("GITHUB_TOKEN=configured\n")
    expect(result.stdout).toContain("PLAIN=1\n")
    expect(result.stdout).not.toContain("host-secret")
    expect(result.stdout).not.toContain("host-token")
    expect(result.stdout).not.toContain("CORRAL_")
  })

  test("the working directory must be inside the root", () => {
    fs.mkdirSync(file("mcp-sub"), { recursive: true })
    expect(wrap("pwd", { CORRAL_MCP_CWD: file("mcp-sub") }).stdout).toBe(file("mcp-sub") + "\n")
    const bad = wrap("echo SHOULD-NOT-RUN", { CORRAL_MCP_CWD: outside })
    expect(bad.status).toBe(126)
    expect(bad.stdout).toBe("")
  })

  test("deny refuses to start, host runs outside nono without corral's variables", () => {
    setMcpOverride("srv", "deny")
    const denied = wrap("echo SHOULD-NOT-RUN")
    expect(denied.status).toBe(126)
    expect(denied.stdout).toBe("")
    expect(denied.stderr).toContain("denied by policy")

    setMcpOverride("srv", "host")
    fs.writeFileSync(path.join(outside, "host-probe"), "")
    const host = wrap(`echo x > ${outside}/mcp-host.txt && echo wrote; env`, { OPENAI_API_KEY: "kept-on-host" })
    expect(host.stdout).toContain("wrote\n")
    expect(fs.existsSync(path.join(outside, "mcp-host.txt"))).toBe(true)
    expect(host.stdout).toContain("OPENAI_API_KEY=kept-on-host")
    expect(host.stdout).not.toContain("CORRAL_")
    fs.rmSync(path.join(outside, "mcp-host.txt"))
    setMcpOverride("srv", null)
  })

  test("fails closed without a root, a server name or a command, and on a bad policy file", () => {
    expect(wrap("echo SHOULD-NOT-RUN", { CORRAL_ROOT: "" }).status).toBe(126)
    expect(wrap("echo SHOULD-NOT-RUN", {}, "").status).toBe(126)
    expect(spawnSync(corral, ["mcp-wrap"], { cwd: root, encoding: "utf8", env: { ...baseEnv, CORRAL_ROOT: root, CORRAL_MCP_NAME: "srv" } }).status).toBe(126)
    fs.mkdirSync(path.join(xdg, "state/corral"), { recursive: true })
    fs.writeFileSync(path.join(xdg, "state/corral/policy.json"), "{nope")
    const broken = wrap("echo SHOULD-NOT-RUN")
    expect(broken.status).toBe(126)
    expect(broken.stdout).toBe("")
  })
})

describe("cli policy and tmp commands", () => {
  const corral = path.join(repo, "bin/corral")
  const xdg = projectsTemp(".corral-cli-")
  const env = {
    PATH: process.env.PATH!,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    XDG_CONFIG_HOME: path.join(xdg, "config"),
    XDG_STATE_HOME: path.join(xdg, "state"),
  }
  afterAll(() => fs.rmSync(xdg, { recursive: true, force: true }))

  const runCli = (args: string[], cwd = root) => spawnSync(corral, args, { cwd, encoding: "utf8", env })

  test("policy and net alias manage overrides identically", () => {
    expect(runCli(["policy", "allow", "example.com"]).status).toBe(0)
    const shown = JSON.parse(runCli(["policy", "show"]).stdout)
    expect(shown.policy.allow).toContain("example.com")

    expect(runCli(["net", "deny", "bad.example"]).status).toBe(0)
    const viaAlias = JSON.parse(runCli(["net", "show"]).stdout)
    expect(viaAlias.policy.allow).toContain("example.com")
    expect(viaAlias.policy.deny).toContain("bad.example")

    expect(runCli(["policy", "--project", "execute", "allow"]).status).toBe(0)
    const proj = JSON.parse(runCli(["policy", "--project", "show"]).stdout)
    expect(proj.policy.execute).toBe("allow")
  })

  test("tmp clean removes stale entries by default and all entries with --all", () => {
    const saved = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = env.XDG_STATE_HOME
    try {
      const dir = projectTempDir(root)
      const oldFile = path.join(dir, "old")
      const freshFile = path.join(dir, "fresh")
      fs.writeFileSync(oldFile, "1")
      fs.writeFileSync(freshFile, "2")
      const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      fs.utimesSync(oldFile, old, old)

      const first = runCli(["tmp", "clean", "--project"])
      expect(first.status).toBe(0)
      expect(first.stdout.trim()).toBe("removed 1 entry")
      expect(fs.existsSync(oldFile)).toBe(false)
      expect(fs.existsSync(freshFile)).toBe(true)

      const second = runCli(["tmp", "clean", "--project", "--all"])
      expect(second.status).toBe(0)
      expect(second.stdout.trim()).toBe("removed 1 entry")
      expect(fs.existsSync(freshFile)).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = saved
    }
  })
})
