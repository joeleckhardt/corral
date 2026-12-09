import { describe, expect, test } from "bun:test"
import { applyChunks, parsePatch, PatchError } from "../src/patch.ts"

const wrap = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")
const update = (content: string, ...lines: string[]) => {
  const [hunk] = parsePatch(wrap("*** Update File: f.txt", ...lines))
  if (hunk?.type !== "update") throw new Error("not an update")
  return applyChunks(content, hunk.chunks, "f.txt")
}

describe("parsePatch", () => {
  test("add, delete, update and move hunks", () => {
    const hunks = parsePatch(
      wrap(
        "*** Add File: new/a.txt",
        "+one",
        "+",
        "+three",
        "*** Delete File: old.txt",
        "*** Update File: from.txt",
        "*** Move to: to.txt",
        "@@ fn",
        " keep",
        "-gone",
        "+new",
        "*** End of File",
      ),
    )
    expect(hunks).toEqual([
      { type: "add", path: "new/a.txt", content: "one\n\nthree\n" },
      { type: "delete", path: "old.txt" },
      {
        type: "update",
        path: "from.txt",
        moveTo: "to.txt",
        chunks: [
          {
            context: "fn",
            lines: [
              [" ", "keep"],
              ["-", "gone"],
              ["+", "new"],
            ],
            eof: true,
          },
        ],
      },
    ])
  })

  test("a bare @@ and changes without a header make chunks", () => {
    const [hunk] = parsePatch(wrap("*** Update File: f", "-a", "+b", "@@", " c", "+d"))
    expect(hunk).toMatchObject({
      chunks: [
        {
          lines: [
            ["-", "a"],
            ["+", "b"],
          ],
        },
        {
          lines: [
            [" ", "c"],
            ["+", "d"],
          ],
        },
      ],
    })
  })

  test("a move without changes is allowed", () => {
    expect(parsePatch(wrap("*** Update File: a", "*** Move to: b"))).toEqual([{ type: "update", path: "a", moveTo: "b", chunks: [] }])
  })

  test("CRLF patch text and trailing blank lines are accepted", () => {
    expect(parsePatch("*** Begin Patch\r\n*** Delete File: a\r\n*** End Patch\r\n\n")).toEqual([{ type: "delete", path: "a" }])
  })

  test("verification errors", () => {
    expect(() => parsePatch("nope")).toThrow("The first line of the patch must be '*** Begin Patch'")
    expect(() => parsePatch("*** Begin Patch\n*** Delete File: a")).toThrow("The last line of the patch must be '*** End Patch'")
    expect(() => parsePatch(wrap())).toThrow("no file operations")
    expect(() => parsePatch(wrap("*** Frobnicate: a"))).toThrow("not a valid hunk header")
    expect(() => parsePatch(wrap("*** Update File: a"))).toThrow("has no changes")
    expect(() => parsePatch(wrap("*** Update File: a", "~x"))).toThrow(PatchError)
    expect(() => parsePatch(wrap("*** Delete File: "))).toThrow("has no file name")
  })
})

describe("applyChunks", () => {
  test("replaces lines and keeps the rest", () => {
    expect(update("a\nb\nc\n", " a", "-b", "+B", " c")).toBe("a\nB\nc\n")
  })

  test("@@ context seeks forward before matching", () => {
    const content = "fn a\n  x\nfn b\n  x\n"
    expect(update(content, "@@ fn b", "-  x", "+  y")).toBe("fn a\n  x\nfn b\n  y\n")
  })

  test("an unknown @@ context fails", () => {
    expect(() => update("a\n", "@@ nope", "-a", "+b")).toThrow("Failed to find context 'nope' in f.txt")
  })

  test("multiple chunks apply in order from a moving cursor", () => {
    expect(update("a\nx\nb\nx\n", "@@", "-a", "+A", "@@", "-x", "+X", "@@", "-x", "+Y")).toBe("A\nX\nb\nY\n")
  })

  test("a later chunk cannot match before the previous one", () => {
    expect(() => update("a\nb\n", "-b", "+B", "@@", "-a", "+A")).toThrow("Failed to find expected lines")
  })

  test("matches ignoring trailing whitespace, then surrounding whitespace", () => {
    expect(update("a  \n  b\nc\n", "-a", "+A")).toBe("A\n  b\nc\n")
    expect(update("a\n  b\nc\n", "-b", "+B")).toBe("a\nB\nc\n")
  })

  test("prefers an exact match over a looser earlier one", () => {
    expect(update("a \na\n", "-a", "+A")).toBe("a \nA\n")
  })

  test("*** End of File anchors the chunk at the end", () => {
    expect(update("x\nend\nx\nend\n", "-end", "+END", "*** End of File")).toBe("x\nend\nx\nEND\n")
  })

  test("a chunk without old lines appends, or inserts after its context", () => {
    expect(update("a\nb\n", "+c")).toBe("a\nb\nc\n")
    expect(update("a\nb\n", "@@ a", "+x")).toBe("a\nx\nb\n")
  })

  test("an addition-only chunk with *** End of File inserts at the end", () => {
    expect(update("a\nb\n", "@@ a", "+x", "*** End of File")).toBe("a\nb\nx\n")
  })

  test("context lines keep the file's text and untouched lines keep their endings", () => {
    expect(update("  keep  \nx\r\ny\n", " keep", "-x", "+X", " y")).toBe("  keep  \nX\r\ny\n")
    expect(update("a\r\nb\n", "-a", "+A", "+A2")).toBe("A\r\nA2\r\nb\n")
    expect(update("a\r\n  b  \r\nc\r\n", " a", "+new", " b")).toBe("a\r\nnew\r\n  b  \r\nc\r\n")
  })

  test("a UTF-8 BOM is kept and the first line still matches", () => {
    expect(update("\uFEFFa\nb\n", "-a", "+A")).toBe("\uFEFFA\nb\n")
    expect(update("\uFEFFa\nb", "-b", "+B")).toBe("\uFEFFa\nB")
  })

  test("retries without a trailing empty line", () => {
    expect(update("a\nb\n", "-b", "-", "+B", "+")).toBe("a\nB\n")
  })

  test("keeps CRLF endings and a missing final newline", () => {
    expect(update("a\r\nb\r\nc\r\n", " a", "-b", "+B", "+B2", " c")).toBe("a\r\nB\r\nB2\r\nc\r\n")
    expect(update("a\nb", "-b", "+B")).toBe("a\nB")
    expect(update("a\r\nb", "-b", "+B")).toBe("a\r\nB")
  })

  test("missing lines are reported with the expected text", () => {
    expect(() => update("a\n", "-nomatch", "+x")).toThrow("Failed to find expected lines in f.txt:\nnomatch")
  })
})
