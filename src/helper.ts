import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { displayPath } from "./sandbox.ts"
import { unifiedDiff } from "./diff.ts"
import type { EditResult, PingResult, ReadResult } from "./types.ts"

const MAX_LIMIT = 2000
const MAX_BYTES = 50 * 1024
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_MEDIA_BYTES = 20 * 1024 * 1024

const MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
}

class HelperError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

type Params = Record<string, unknown>

function str(params: Params, key: string): string {
  const value = params[key]
  if (typeof value !== "string") throw new HelperError(`${key} must be a string`, "EINVAL")
  return value
}

function int(params: Params, key: string): number | undefined {
  const value = params[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isInteger(value)) throw new HelperError(`${key} must be an integer`, "EINVAL")
  return value
}

function expandTilde(input: string): string {
  return input === "~" ? os.homedir() : input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input
}

/** Resolves against the root and shows paths relative to it, like OpenCode's own tools. */
function resolvePath(params: Params): { resolved: string; display: string } {
  const root = params.root === undefined ? process.cwd() : str(params, "root")
  const resolved = path.resolve(root, expandTilde(str(params, "path")))
  return { resolved, display: displayPath(root, resolved) }
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

/** Opens a regular file without ever blocking on a FIFO, and returns its fd and stat. */
function openRegular(resolved: string, display: string, maxBytes: number): { fd: number; stat: fs.Stats } {
  const kind = fs.statSync(resolved)
  if (!kind.isFile()) throw new HelperError(`Cannot read special file: ${display}`, "EINVAL")
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new HelperError(`Cannot read special file: ${display}`, "EINVAL")
    if (stat.size > maxBytes) throw new HelperError(`${display} is too large (${stat.size} bytes, limit ${maxBytes})`, "EFBIG")
    return { fd, stat }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function readFd(fd: number, size: number): Buffer {
  const buffer = Buffer.alloc(size)
  let total = 0
  while (total < size) {
    const n = fs.readSync(fd, buffer, total, size - total, total)
    if (n === 0) break
    total += n
  }
  return buffer.subarray(0, total)
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text)
  if (buffer.length <= maxBytes) return text
  return buffer.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "") + "… (line truncated)"
}

function read(params: Params): ReadResult {
  const { resolved, display } = resolvePath(params)
  const stat = fs.statSync(resolved)
  const offset = int(params, "offset") ?? 1
  const limit = Math.min(int(params, "limit") ?? MAX_LIMIT, MAX_LIMIT)
  if (offset < 1) throw new HelperError("offset must be 1 or greater", "EINVAL")
  if (limit < 1) throw new HelperError("limit must be 1 or greater", "EINVAL")

  if (stat.isDirectory()) {
    const all = fs
      .readdirSync(resolved, { withFileTypes: true })
      .map((entry) => {
        const isDir =
          entry.isDirectory() ||
          (entry.isSymbolicLink() && fs.statSync(path.join(resolved, entry.name), { throwIfNoEntry: false })?.isDirectory())
        return isDir ? `${entry.name}/` : entry.name
      })
      .sort()
    if (offset > Math.max(all.length, 1)) throw new HelperError(`offset ${offset} is out of range (directory has ${all.length} entries)`, "EINVAL")
    const entries = all.slice(offset - 1, offset - 1 + limit)
    const end = offset - 1 + entries.length
    return {
      type: "directory",
      resolvedPath: resolved,
      entries,
      offset,
      ...(end < all.length ? { next: end + 1 } : {}),
      truncated: end < all.length,
    }
  }

  const mime = MEDIA[path.extname(resolved).toLowerCase()]
  const { fd } = openRegular(resolved, display, mime ? MAX_MEDIA_BYTES : MAX_FILE_BYTES)
  let buffer: Buffer
  try {
    buffer = readFd(fd, fs.fstatSync(fd).size)
  } finally {
    fs.closeSync(fd)
  }
  if (mime) {
    return {
      type: "media",
      resolvedPath: resolved,
      mime,
      name: path.basename(resolved),
      dataUri: `data:${mime};base64,${buffer.toString("base64")}`,
    }
  }
  if (buffer.subarray(0, 8192).includes(0)) throw new HelperError(`Cannot read binary file: ${display}`, "EBINARY")

  const text = buffer.toString("utf8")
  const endsWithNewline = text.endsWith("\n")
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  if (offset > Math.max(lines.length, 1)) throw new HelperError(`offset ${offset} is out of range (file has ${lines.length} lines)`, "EINVAL")
  const slice: string[] = []
  let bytes = 0
  for (let i = offset - 1; i < lines.length && slice.length < limit; i++) {
    const line = truncateUtf8(lines[i]!.replace(/\r$/, ""), MAX_BYTES)
    const size = Buffer.byteLength(line) + 1
    if (slice.length > 0 && bytes + size > MAX_BYTES) break
    slice.push(line)
    bytes += size
  }
  const end = offset - 1 + slice.length
  const truncated = end < lines.length
  const complete = !truncated && offset === 1 && endsWithNewline
  return {
    type: "text",
    resolvedPath: resolved,
    content: slice.join("\n") + (complete ? "\n" : ""),
    lines: slice,
    startLine: offset,
    endLine: end,
    totalLines: lines.length,
    ...(truncated ? { next: end + 1 } : {}),
    truncated,
  }
}

function toEol(text: string, eol: string): string {
  return text.replace(/\r?\n/g, eol)
}

interface Match {
  start: number
  end: number
  replacement: string
}

function exactMatches(content: string, from: string, to: string): Match[] {
  const found: Match[] = []
  for (let at = content.indexOf(from); at !== -1; at = content.indexOf(from, at + from.length)) {
    found.push({ start: at, end: at + from.length, replacement: to })
  }
  return found
}

/** `oldString` without carriage returns matches CRLF and LF line endings alike; each match keeps its own EOL. */
function eolMatches(content: string, oldString: string, newString: string, eol: string): Match[] {
  const pattern = new RegExp(
    oldString
      .split("\n")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\r?\\n"),
    "g",
  )
  return [...content.matchAll(pattern)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    replacement: toEol(newString, m[0].includes("\r\n") ? "\r\n" : m[0].includes("\n") ? "\n" : eol),
  }))
}

/** Line-aligned matches that are equal once trailing whitespace is dropped from every line. */
function looseMatches(content: string, oldString: string, newString: string): Match[] {
  const endsWithNewline = /\r?\n$/.test(oldString)
  const wanted = oldString
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
  const replacement = endsWithNewline ? newString.replace(/\r?\n$/, "") : newString
  const lines = content.split("\n")
  const starts: number[] = []
  let offset = 0
  for (const line of lines) {
    starts.push(offset)
    offset += line.length + 1
  }
  const matches: Match[] = []
  for (let i = 0; i + wanted.length <= lines.length; i++) {
    if (wanted.every((line, k) => lines[i + k]!.trimEnd() === line)) {
      const last = i + wanted.length - 1
      matches.push({ start: starts[i]!, end: starts[last]! + lines[last]!.replace(/\r$/, "").length, replacement })
      i += wanted.length - 1
    }
  }
  return matches
}

function applyEdit(content: string, params: Params): { next: string; replacements: number } {
  const oldString = str(params, "oldString")
  const newString = str(params, "newString")
  const replaceAll = params.replaceAll === true
  if (oldString === newString) throw new HelperError("oldString and newString are identical; nothing to change", "EINVAL")
  if (oldString === "") {
    if (content !== "") throw new HelperError("oldString is empty but the file is not; provide the text to replace", "EINVAL")
    return { next: newString, replacements: 1 }
  }

  const eol = content.includes("\r\n") ? "\r\n" : "\n"
  const onlyCrDiffers = oldString.replaceAll("\r", "") === newString.replaceAll("\r", "")
  const strategies: Array<() => Match[]> = [() => exactMatches(content, oldString, newString)]
  if (!onlyCrDiffers) {
    strategies.push(
      oldString.includes("\r")
        ? () => exactMatches(content, toEol(oldString, eol), toEol(newString, eol))
        : () => (content.includes("\r") ? eolMatches(content, oldString, newString, eol) : []),
    )
  }
  strategies.push(() => looseMatches(content, oldString, newString))

  for (const find of strategies) {
    const matches = find()
    if (matches.length === 0) continue
    if (matches.length > 1 && !replaceAll) {
      throw new HelperError("Found multiple matches for oldString. Provide more surrounding context or set replaceAll: true.", "EMULTIPLE")
    }
    let next = content
    for (const m of [...matches].reverse()) next = next.slice(0, m.start) + m.replacement + next.slice(m.end)
    return { next, replacements: matches.length }
  }
  throw new HelperError("oldString not found in file", "ENOMATCH")
}

function edit(params: Params): EditResult {
  const { resolved, display } = resolvePath(params)
  const dryRun = params.dryRun === true
  const kind = fs.statSync(resolved)
  if (!kind.isFile()) throw new HelperError(`Cannot edit special file: ${display}`, "EINVAL")
  const fd = fs.openSync(resolved, fs.constants.O_RDWR | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new HelperError(`Cannot edit special file: ${display}`, "EINVAL")
    if (stat.size > MAX_FILE_BYTES) throw new HelperError(`${display} is too large (${stat.size} bytes, limit ${MAX_FILE_BYTES})`, "EFBIG")
    const raw = readFd(fd, stat.size)
    let before: string
    try {
      before = new TextDecoder("utf-8", { fatal: true }).decode(raw)
    } catch {
      throw new HelperError(`Cannot edit ${display}: it is not valid UTF-8`, "EBINARY")
    }
    const hash = `${stat.dev}:${stat.ino}:${sha256(raw)}`
    if (!dryRun && params.expectedHash !== undefined && params.expectedHash !== hash) {
      throw new HelperError(`${display} changed while the edit was pending; read it again and retry`, "ECHANGED")
    }
    const { next, replacements } = applyEdit(before, params)
    const diff = unifiedDiff(display, before, next)
    // In place through the verified fd, so the file keeps its inode and mode.
    if (!dryRun) {
      const bytes = Buffer.from(next)
      fs.ftruncateSync(fd, 0)
      let written = 0
      while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written, written)
    }
    return { resolvedPath: resolved, relativePath: display, replacements, ...diff, hash }
  } finally {
    fs.closeSync(fd)
  }
}

function handle(method: string, params: Params): PingResult | ReadResult | EditResult {
  switch (method) {
    case "ping":
      return { pid: process.pid, cwd: process.cwd(), runtime: process.versions.bun ? "bun" : "node" }
    case "read":
      return read(params)
    case "edit":
      return edit(params)
    default:
      throw new HelperError(`unknown method ${method}`, "EINVAL")
  }
}

function describe(method: string, params: Params, error: unknown): { message: string; code?: string } {
  const err = error as NodeJS.ErrnoException
  const target = typeof params.path === "string" ? params.path : method
  switch (err.code) {
    case "EACCES":
    case "EPERM":
      return { code: err.code, message: `Sandbox denied ${method} of ${target}: ${err.message}` }
    case "ENOENT":
      return { code: err.code, message: `File not found: ${target}` }
    default:
      return { code: err.code, message: err.message ?? String(error) }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** JSON-lines server on stdio. Only responses go to stdout. */
export function runHelperServer(): void {
  const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n")
  const rl = readline.createInterface({ input: process.stdin })
  rl.on("line", (line) => {
    if (!line.trim()) return
    let request: unknown
    try {
      request = JSON.parse(line)
    } catch {
      return send({ id: null, ok: false, error: { message: "invalid JSON request", code: "EINVAL" } })
    }
    if (
      !isPlainObject(request) ||
      (typeof request.id !== "number" && typeof request.id !== "string") ||
      typeof request.method !== "string" ||
      (request.params !== undefined && !isPlainObject(request.params))
    ) {
      const id = isPlainObject(request) && (typeof request.id === "number" || typeof request.id === "string") ? request.id : null
      return send({ id, ok: false, error: { message: "invalid request", code: "EINVAL" } })
    }
    const params = (request.params ?? {}) as Params
    try {
      send({ id: request.id, ok: true, result: handle(request.method, params) })
    } catch (error) {
      send({ id: request.id, ok: false, error: describe(request.method, params, error) })
    }
  })
  // Exits once stdout has drained instead of cutting off buffered responses.
  rl.on("close", () => process.stdout.end())
}
