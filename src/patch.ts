export class PatchError extends Error {}

type Kind = " " | "-" | "+"

export interface Chunk {
  context?: string
  lines: Array<[kind: Kind, text: string]>
  eof: boolean
}

export type Hunk =
  | { type: "add"; path: string; content: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; moveTo?: string; chunks: Chunk[] }

function header(line: string, prefix: string): string | undefined {
  if (!line.startsWith(prefix)) return undefined
  const value = line.slice(prefix.length).trim()
  if (value === "") throw new PatchError(`'${line}' has no file name`)
  return value
}

function parseChunks(lines: string[], from: number, end: number, file: string): { chunks: Chunk[]; next: number } {
  const chunks: Chunk[] = []
  let chunk: Chunk | undefined
  let i = from
  for (; i < end; i++) {
    const line = lines[i]!
    if (line === "*** End of File") {
      if (!chunk) throw new PatchError(`'*** End of File' in ${file} must follow a change`)
      chunk.eof = true
      i++
      break
    }
    if (line.startsWith("*** ")) break
    if (line === "@@" || line.startsWith("@@ ")) {
      chunk = { context: line.slice(3) || undefined, lines: [], eof: false }
      chunks.push(chunk)
      continue
    }
    if (!chunk) {
      chunk = { lines: [], eof: false }
      chunks.push(chunk)
    }
    // A bare empty line stands for an empty context line, which models often emit.
    const kind = line === "" ? " " : line[0]
    if (kind !== " " && kind !== "-" && kind !== "+") throw new PatchError(`Invalid line in update of ${file}: '${line}'`)
    chunk.lines.push([kind, line.slice(1)])
  }
  return { chunks, next: i }
}

export function parsePatch(text: string): Hunk[] {
  const lines = text.trim().split(/\r?\n/)
  if (lines[0] !== "*** Begin Patch") throw new PatchError("The first line of the patch must be '*** Begin Patch'")
  if (lines.length < 2 || lines.at(-1) !== "*** End Patch") throw new PatchError("The last line of the patch must be '*** End Patch'")
  const end = lines.length - 1
  const hunks: Hunk[] = []
  let i = 1
  while (i < end) {
    const line = lines[i]!
    const add = header(line, "*** Add File: ")
    const remove = header(line, "*** Delete File: ")
    const update = header(line, "*** Update File: ")
    i++
    if (add !== undefined) {
      let content = ""
      for (; i < end && lines[i]!.startsWith("+"); i++) content += lines[i]!.slice(1) + "\n"
      hunks.push({ type: "add", path: add, content })
    } else if (remove !== undefined) {
      hunks.push({ type: "delete", path: remove })
    } else if (update !== undefined) {
      const moveTo = i < end ? header(lines[i]!, "*** Move to: ") : undefined
      if (moveTo !== undefined) i++
      const { chunks, next } = parseChunks(lines, i, end, update)
      if (moveTo === undefined && chunks.length === 0) throw new PatchError(`Update of ${update} has no changes`)
      i = next
      hunks.push({ type: "update", path: update, ...(moveTo !== undefined ? { moveTo } : {}), chunks })
    } else {
      throw new PatchError(
        `'${line}' is not a valid hunk header. Valid headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
      )
    }
  }
  if (hunks.length === 0) throw new PatchError("The patch contains no file operations")
  return hunks
}

const matchers: Array<(a: string, b: string) => boolean> = [
  (a, b) => a === b,
  (a, b) => a.trimEnd() === b.trimEnd(),
  (a, b) => a.trim() === b.trim(),
]

/** Index of the first match at or after `start`, trying exact, then trailing-whitespace-insensitive, then trimmed. */
function seek(lines: string[], pattern: string[], start: number, eof: boolean): number {
  if (pattern.length === 0) return start
  if (pattern.length > lines.length) return -1
  const from = eof ? Math.max(start, lines.length - pattern.length) : start
  for (const same of matchers) {
    for (let i = from; i + pattern.length <= lines.length; i++) {
      if (pattern.every((line, k) => same(lines[i + k]!, line))) return i
    }
  }
  return -1
}

const oldLines = (change: Chunk["lines"]) => change.filter(([kind]) => kind !== "+").map(([, text]) => text)

/** Drops the final empty line models often append; undefined when there is none. */
function withoutTrailingEmpty(change: Chunk["lines"]): Chunk["lines"] | undefined {
  const old = change.findLastIndex(([kind]) => kind !== "+")
  if (old < 0 || change[old]![1] !== "") return undefined
  const added = change.findLastIndex(([kind]) => kind !== "-")
  return change.filter(([kind, text], i) => i !== old && !(i === added && kind === "+" && text === ""))
}

/** Applies update chunks to `content`, keeping its BOM, line endings and final newline. */
export function applyChunks(content: string, chunks: Chunk[], file: string): string {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : ""
  const raw = content.slice(bom.length).split("\n")
  if (raw.at(-1) === "") raw.pop()
  const dominant = content.includes("\r\n") ? "\r" : ""
  const finalNewline = content === "" || content.endsWith("\n")
  // An unterminated last line gets the dominant ending for now; it is stripped again below.
  if (!finalNewline) raw[raw.length - 1] += dominant
  const lines = raw.map((line) => line.replace(/\r$/, ""))
  let cursor = 0
  const replacements: Array<[start: number, length: number, lines: string[]]> = []

  // Context lines keep the file's own text. An added line takes the ending of the line it replaces, else the dominant one.
  const rebuild = (change: Chunk["lines"], at: number, length: number): string[] => {
    const original = raw.slice(at, at + length)
    const out: string[] = []
    let taken = 0
    let removed: string[] = []
    let added = 0
    for (const [kind, text] of change) {
      if (kind === " ") {
        out.push(original[taken++]!)
        removed = []
        added = 0
      } else if (kind === "-") {
        removed.push(original[taken++]!.endsWith("\r") ? "\r" : "")
      } else {
        out.push(text + (removed[added++] ?? dominant))
      }
    }
    return out
  }

  for (const chunk of chunks) {
    if (chunk.context !== undefined) {
      const at = seek(lines, [chunk.context], cursor, false)
      if (at < 0) throw new PatchError(`Failed to find context '${chunk.context}' in ${file}`)
      cursor = at + 1
    }
    let change = chunk.lines
    let old = oldLines(change)
    if (old.length === 0) {
      replacements.push([chunk.context === undefined || chunk.eof ? lines.length : cursor, 0, rebuild(change, lines.length, 0)])
      continue
    }
    let at = seek(lines, old, cursor, chunk.eof)
    const trimmed = at < 0 ? withoutTrailingEmpty(change) : undefined
    if (trimmed) {
      change = trimmed
      old = oldLines(change)
      at = seek(lines, old, cursor, chunk.eof)
    }
    if (at < 0) throw new PatchError(`Failed to find expected lines in ${file}:\n${oldLines(chunk.lines).join("\n")}`)
    replacements.push([at, old.length, rebuild(change, at, old.length)])
    cursor = at + old.length
  }

  replacements.sort((a, b) => a[0] - b[0])
  for (const [start, length, next] of replacements.reverse()) raw.splice(start, length, ...next)
  if (finalNewline) return bom + (raw.length > 0 ? raw.join("\n") + "\n" : "")
  return bom + raw.join("\n").replace(/\r$/, "")
}
