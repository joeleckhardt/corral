import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { unifiedDiff } from "../src/diff.ts"

const header = (file: string) => `Index: ${file}\n${"=".repeat(67)}\n--- ${file}\n+++ ${file}\n`

describe("unifiedDiff", () => {
  test("single replacement", () => {
    const diff = unifiedDiff("a.txt", "alpha\nbeta\ngamma\n", "alpha\nBETA\ngamma\n")
    expect(diff).toEqual({
      patch: header("a.txt") + "@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n",
      additions: 1,
      deletions: 1,
    })
  })

  test("no change yields only the header", () => {
    expect(unifiedDiff("a", "x\n", "x\n")).toEqual({ patch: header("a"), additions: 0, deletions: 0 })
  })

  test("distant changes become separate hunks", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line${i}`).join("\n") + "\n"
    const after = before.replace("line2\n", "LINE2\n").replace("line17\n", "LINE17\n")
    const { patch, additions, deletions } = unifiedDiff("a", before, after)
    expect(patch.match(/^@@/gm)).toHaveLength(2)
    expect(patch).toContain("@@ -1,6 +1,6 @@")
    expect(patch).toContain("@@ -15,6 +15,6 @@")
    expect([additions, deletions]).toEqual([2, 2])
  })

  test("nearby changes share a hunk", () => {
    const before = Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n") + "\n"
    const after = before.replace("l2\n", "L2\n").replace("l6\n", "L6\n")
    expect(unifiedDiff("a", before, after).patch.match(/^@@/gm)).toHaveLength(1)
  })

  test("missing trailing newline is marked", () => {
    const { patch } = unifiedDiff("a", "one\ntwo", "one\nTWO")
    expect(patch).toContain("-two\n\\ No newline at end of file\n+TWO\n\\ No newline at end of file\n")
  })

  test("adding a trailing newline", () => {
    const { patch, additions, deletions } = unifiedDiff("a", "one", "one\n")
    expect(patch).toContain("-one\n\\ No newline at end of file\n+one\n")
    expect([additions, deletions]).toEqual([1, 1])
  })

  test("empty file to content and back", () => {
    expect(unifiedDiff("a", "", "x\ny\n").patch).toContain("@@ -0,0 +1,2 @@\n+x\n+y\n")
    expect(unifiedDiff("a", "x\ny\n", "").patch).toContain("@@ -1,2 +0,0 @@\n-x\n-y\n")
  })

  test("CRLF lines are preserved and compared with their terminator", () => {
    const { patch, additions, deletions } = unifiedDiff("a", "a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n")
    expect(patch).toContain(" a\r\n-b\r\n+B\r\n c\r\n")
    expect([additions, deletions]).toEqual([1, 1])
  })

  test("is accepted by patch(1) and reproduces the new content", () => {
    const before = Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n") + "\n"
    const after = before.replace("row 3\n", "").replace("row 20\n", "row 20\nextra\nlines\n").replace("row 28\n", "changed\n")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corral-diff-"))
    try {
      fs.writeFileSync(path.join(dir, "f"), before)
      fs.writeFileSync(path.join(dir, "p.diff"), unifiedDiff("f", before, after).patch)
      const result = spawnSync("patch", ["-p0", "-i", "p.diff"], { cwd: dir, encoding: "utf8" })
      expect(result.status).toBe(0)
      expect(fs.readFileSync(path.join(dir, "f"), "utf8")).toBe(after)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("an oversized patch is truncated with a notice", () => {
    const before = Array.from({ length: 60_000 }, (_, i) => `line ${i}`).join("\n") + "\n"
    const after = before.replace(/line (\d+)/g, "LINE $1")
    const { patch } = unifiedDiff("big.txt", before, after)
    expect(patch.length).toBeLessThan(300 * 1024)
    expect(patch.endsWith("\n... (diff truncated)\n")).toBe(true)
  })
})
