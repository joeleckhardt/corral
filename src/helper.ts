import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { displayPath, which } from "./sandbox.ts"
import { unifiedDiff } from "./diff.ts"
import { applyChunks, parsePatch, PatchError } from "./patch.ts"
import type { EditResult, GlobEntry, GlobResult, GrepMatch, GrepResult, PingResult, PlanFile, PlanResult, ReadResult } from "./types.ts"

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
function resolveTarget(params: Params, input: string): { resolved: string; display: string } {
  const root = params.root === undefined ? process.cwd() : str(params, "root")
  const resolved = path.resolve(root, expandTilde(input))
  return { resolved, display: displayPath(root, resolved) }
}

function resolvePath(params: Params): { resolved: string; display: string } {
  return resolveTarget(params, str(params, "path"))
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

/**
 * Opens a regular UTF-8 text file that is about to be changed; the caller closes the fd. The hash pins device,
 * inode and content. A file with several names is refused: the sandbox checks paths, so another name could
 * lead to a protected file.
 */
function openText(
  resolved: string,
  display: string,
  verb: string,
  flags: number,
): { fd: number; raw: Buffer; text: string; hash: string; mode: number; dev: number; ino: number } {
  const kind = fs.statSync(resolved)
  if (!kind.isFile()) throw new HelperError(`Cannot ${verb} special file: ${display}`, "EINVAL")
  const fd = fs.openSync(resolved, flags | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new HelperError(`Cannot ${verb} special file: ${display}`, "EINVAL")
    checkSize(display, stat.size)
    if (stat.nlink > 1) throw new HelperError(`Cannot ${verb} ${display}: it has multiple hard links`, "EINVAL")
    const raw = readFd(fd, stat.size)
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
    } catch {
      throw new HelperError(`Cannot ${verb} ${display}: it is not valid UTF-8`, "EBINARY")
    }
    return { fd, raw, text, hash: `${stat.dev}:${stat.ino}:${sha256(raw)}`, mode: stat.mode, dev: stat.dev, ino: stat.ino }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function checkSize(display: string, size: number): void {
  if (size > MAX_FILE_BYTES) throw new HelperError(`${display} is too large (${size} bytes, limit ${MAX_FILE_BYTES})`, "EFBIG")
}

function writeBytes(fd: number, bytes: Buffer): void {
  fs.ftruncateSync(fd, 0)
  let written = 0
  while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written, written)
}

function writeFd(fd: number, text: string): void {
  writeBytes(fd, Buffer.from(text))
}

function restoreFile(resolved: string, raw: Buffer, mode: number): void {
  const perm = mode & 0o777
  const fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, perm)
  try {
    writeBytes(fd, raw)
    fs.fchmodSync(fd, perm)
  } finally {
    fs.closeSync(fd)
  }
}

/** Creates missing parent directories for `filePath` and registers rollback steps to remove them if commit fails. */
function ensureParentDir(filePath: string, undo: Array<() => void>): void {
  const missing: string[] = []
  let dir = path.dirname(filePath)
  while (!fs.statSync(dir, { throwIfNoEntry: false })) {
    missing.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const d of missing.reverse()) {
    fs.mkdirSync(d)
    undo.push(() => {
      try {
        fs.rmdirSync(d)
      } catch {}
    })
  }
}

function edit(params: Params): EditResult {
  const { resolved, display } = resolvePath(params)
  const dryRun = params.dryRun === true
  const { fd, text: before, hash } = openText(resolved, display, "edit", fs.constants.O_RDWR)
  try {
    if (!dryRun && params.expectedHash !== undefined && params.expectedHash !== hash) {
      throw new HelperError(`${display} changed while the edit was pending; read it again and retry`, "ECHANGED")
    }
    const { next, replacements } = applyEdit(before, params)
    const diff = unifiedDiff(display, before, next)
    // In place through the verified fd, so the file keeps its inode and mode.
    if (!dryRun) writeFd(fd, next)
    return { resolvedPath: resolved, relativePath: display, replacements, ...diff, hash }
  } finally {
    fs.closeSync(fd)
  }
}

interface Snapshot {
  fd?: number
  raw?: Buffer
  mode?: number
  dev?: number
  ino?: number
  hash: string
  display: string
}

interface Change {
  resolved: string
  after?: string
  moveTo?: string
}

interface Planned {
  files: PlanFile[]
  paths: string[]
  changes: Change[]
}

/** Reads a path's text for planning; undefined when it does not exist. `writable` paths stay open for in-place writes. */
type ReadPath = (resolved: string, display: string, writable: boolean) => string | undefined

/**
 * Two-phase change of one or more files. The dry run reports the plan and a hash per path; the commit
 * re-verifies every hash before writing anything, and rolls back earlier changes if a later file fails.
 */
function changeFiles(params: Params, noun: string, plan: (read: ReadPath) => Planned): PlanResult {
  const dryRun = params.dryRun === true
  const expected = params.expectedHashes
  if (!dryRun && !isPlainObject(expected)) throw new HelperError("expectedHashes must be an object", "EINVAL")
  const snapshots = new Map<string, Snapshot>()
  // Checked as each path is read, before the patch is applied to what may be different content.
  const verify = (resolved: string, display: string, hash: string) => {
    if (!dryRun && (expected as Params)[resolved] !== hash) {
      throw new HelperError(`${display} changed while the ${noun} was pending; read it again and retry`, "ECHANGED")
    }
  }
  try {
    const planned = plan((resolved, display, writable) => {
      if (!fs.statSync(resolved, { throwIfNoEntry: false })) {
        verify(resolved, display, "absent")
        snapshots.set(resolved, { hash: "absent", display })
        return undefined
      }
      const { fd, raw, text, hash, mode, dev, ino } = openText(resolved, display, noun, writable && !dryRun ? fs.constants.O_RDWR : fs.constants.O_RDONLY)
      try {
        verify(resolved, display, hash)
      } catch (error) {
        fs.closeSync(fd)
        throw error
      }
      if (!writable || dryRun) fs.closeSync(fd)
      snapshots.set(resolved, { fd: writable && !dryRun ? fd : undefined, raw, mode, dev, ino, hash, display })
      return text
    })
    const hashes: Record<string, string> = {}
    for (const [resolved, snap] of snapshots) hashes[resolved] = snap.hash
    if (!dryRun) {
      const undo: Array<() => void> = []
      try {
        for (const { resolved, after, moveTo } of planned.changes) {
          const snap = snapshots.get(resolved)!
          if (after === undefined) {
            fs.unlinkSync(resolved)
            undo.push(() => restoreFile(resolved, snap.raw!, snap.mode!))
          } else if (snap.fd !== undefined) {
            undo.push(() => writeBytes(snap.fd!, snap.raw!))
            writeFd(snap.fd, after)
          } else {
            ensureParentDir(resolved, undo)
            createFile(resolved, after, snap.display, noun)
            undo.push(() => fs.unlinkSync(resolved))
          }
          if (moveTo !== undefined) {
            const destSnap = snapshots.get(moveTo)
            const sameFile = destSnap?.ino !== undefined && destSnap.dev === snap.dev && destSnap.ino === snap.ino
            ensureParentDir(moveTo, undo)
            fs.renameSync(resolved, moveTo)
            undo.push(() => {
              fs.renameSync(moveTo, resolved)
              if (destSnap?.raw !== undefined && !sameFile) restoreFile(moveTo, destSnap.raw, destSnap.mode!)
            })
          }
        }
      } catch (error) {
        for (const step of undo.reverse()) {
          try {
            step()
          } catch {}
        }
        throw error
      }
    }
    return { files: planned.files, paths: planned.paths, hashes }
  } finally {
    for (const snap of snapshots.values()) if (snap.fd !== undefined) fs.closeSync(snap.fd)
  }
}

function createFile(resolved: string, text: string, display: string, noun: string): void {
  let fd: number
  try {
    fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o666)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new HelperError(`${display} changed while the ${noun} was pending; read it again and retry`, "ECHANGED")
    }
    throw error
  }
  try {
    writeFd(fd, text)
  } catch (error) {
    fs.closeSync(fd)
    try {
      fs.unlinkSync(resolved)
    } catch {}
    throw error
  }
  fs.closeSync(fd)
}

function write(params: Params): PlanResult {
  const { resolved, display } = resolvePath(params)
  const content = str(params, "content")
  checkSize(display, Buffer.byteLength(content))
  return changeFiles(params, "write", (read) => {
    const before = read(resolved, display, true)
    const file: PlanFile = {
      resolvedPath: resolved,
      relativePath: display,
      status: before === undefined ? "added" : "modified",
      ...unifiedDiff(display, before ?? "", content),
    }
    return { files: [file], paths: [resolved], changes: [{ resolved, after: content }] }
  })
}

function patch(params: Params): PlanResult {
  const patchText = str(params, "patchText")
  return changeFiles(params, "patch", (read) => {
    const planned: Planned = { files: [], paths: [], changes: [] }
    const target = (input: string) => {
      const { resolved, display } = resolveTarget(params, input)
      if (planned.paths.includes(resolved)) throw new PatchError(`${display} is touched more than once`)
      planned.paths.push(resolved)
      return { resolved, display }
    }
    try {
      for (const hunk of parsePatch(patchText)) {
        const { resolved, display } = target(hunk.path)
        if (hunk.type === "add") {
          const before = read(resolved, display, true) ?? ""
          planned.files.push({ resolvedPath: resolved, relativePath: display, status: "added", ...unifiedDiff(display, before, hunk.content) })
          planned.changes.push({ resolved, after: hunk.content })
          continue
        }
        const move = hunk.type === "update" ? hunk.moveTo : undefined
        const before = read(resolved, display, hunk.type === "update")
        if (before === undefined) throw new PatchError(`Failed to read file to ${hunk.type}: ${display}`)
        if (hunk.type === "delete") {
          planned.files.push({ resolvedPath: resolved, relativePath: display, status: "deleted", ...unifiedDiff(display, before, "") })
          planned.changes.push({ resolved })
          continue
        }
        const after = applyChunks(before, hunk.chunks, display)
        const dest = move === undefined ? { resolved, display } : target(move)
        // A move writes the source in place, then renames it over the destination, whose content is what gets replaced.
        const replaced = move === undefined ? before : (read(dest.resolved, dest.display, false) ?? before)
        planned.files.push({ resolvedPath: dest.resolved, relativePath: dest.display, status: "modified", ...unifiedDiff(dest.display, replaced, after) })
        planned.changes.push({ resolved, after, ...(move !== undefined ? { moveTo: dest.resolved } : {}) })
      }
    } catch (error) {
      if (error instanceof PatchError) throw new HelperError(`patch verification failed: ${error.message}`, "EINVAL")
      throw error
    }
    return planned
  })
}

const DEFAULT_GLOB_LIMIT = 100
const DEFAULT_GREP_LIMIT = 100
const MAX_SEARCH_LIMIT = 2000
const MAX_LINE_LENGTH = 2000
const MAX_RG_BUFFER = 32 * 1024 * 1024

function globToRegExp(pattern: string): RegExp {
  let re = "^"
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++
        if (pattern[i + 1] === "/") {
          i++
          re += "(?:.*/)?"
        } else {
          re += ".*"
        }
      } else {
        re += "[^/]*"
      }
    } else if (ch === "?") {
      re += "[^/]"
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1)
      if (end !== -1) {
        let cls = pattern.slice(i + 1, end)
        if (cls.startsWith("!")) cls = "^" + cls.slice(1)
        re += `[${cls}]`
        i = end
      } else {
        re += "\\["
      }
    } else if (ch === "{") {
      const end = pattern.indexOf("}", i + 1)
      if (end !== -1) {
        const alts = pattern
          .slice(i + 1, end)
          .split(",")
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        re += `(?:${alts.join("|")})`
        i = end
      } else {
        re += "\\{"
      }
    } else if (/[.+^$()|\\]/.test(ch)) {
      re += "\\" + ch
    } else {
      re += ch
    }
  }
  return new RegExp(re + "$")
}

function checkTargetAccess(target: string, display: string, method: string): fs.Stats {
  const stat = fs.statSync(target)
  if (stat.isDirectory()) {
    // Opening the directory forces the kernel to enforce read permission on the root itself.
    fs.readdirSync(target)
  } else if (stat.isFile()) {
    const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    fs.closeSync(fd)
  } else {
    throw new HelperError(`Cannot ${method} special file: ${display}`, "EINVAL")
  }
  return stat
}

function glob(params: Params): GlobResult {
  const pattern = str(params, "pattern")
  const root = params.root === undefined ? process.cwd() : str(params, "root")
  const targetInput = params.path === undefined ? "." : str(params, "path")
  const { resolved: searchDir, display } = resolveTarget(params, targetInput)
  const hidden = params.hidden === true
  const rawLimit = int(params, "limit") ?? DEFAULT_GLOB_LIMIT
  if (rawLimit < 1) throw new HelperError("limit must be 1 or greater", "EINVAL")
  const limit = Math.min(rawLimit, MAX_SEARCH_LIMIT)

  const stat = checkTargetAccess(searchDir, display, "glob")
  if (!stat.isDirectory()) throw new HelperError(`glob path is not a directory: ${display}`, "ENOTDIR")

  const rg = which("rg")
  const files: Array<{ resolvedPath: string; mtime: number }> = []
  let truncated = false

  if (rg) {
    const args = ["--files", "--glob", pattern, "--color=never"]
    if (hidden) args.push("--hidden", "--glob", "!.git")
    args.push(".")
    const res = spawnSync(rg, args, { cwd: searchDir, encoding: "utf8", maxBuffer: MAX_RG_BUFFER })
    if (res.error) throw res.error
    const lines = (res.stdout ?? "").split("\n").filter(Boolean)
    const items: Array<{ resolvedPath: string; mtime: number }> = []
    for (const line of lines) {
      const rel = line.startsWith("./") ? line.slice(2) : line
      const full = path.resolve(searchDir, rel)
      let mtime = 0
      try {
        mtime = fs.statSync(full).mtimeMs
      } catch {
        continue
      }
      items.push({ resolvedPath: full, mtime })
    }
    items.sort((a, b) => b.mtime - a.mtime || a.resolvedPath.localeCompare(b.resolvedPath))
    truncated = items.length > limit
    files.push(...items.slice(0, limit))
  } else {
    const matcher = globToRegExp(pattern)
    const walk = (dir: string, relBase: string) => {
      let dirEntries: fs.Dirent[]
      try {
        dirEntries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of dirEntries) {
        if (entry.name === ".git") continue
        if (!hidden && entry.name.startsWith(".")) continue
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full, rel)
        } else if (entry.isFile() && matcher.test(rel)) {
          let mtime = 0
          try {
            mtime = fs.statSync(full).mtimeMs
          } catch {
            continue
          }
          files.push({ resolvedPath: full, mtime })
        }
      }
    }
    walk(searchDir, "")
    files.sort((a, b) => b.mtime - a.mtime || a.resolvedPath.localeCompare(b.resolvedPath))
    if (files.length > limit) {
      truncated = true
      files.length = limit
    }
  }

  const entries: GlobEntry[] = files.map(({ resolvedPath }) => ({
    path: path.relative(root, resolvedPath) || ".",
    resolvedPath,
    type: "file",
  }))
  return { entries, truncated }
}

function grep(params: Params): GrepResult {
  const pattern = str(params, "pattern")
  const root = params.root === undefined ? process.cwd() : str(params, "root")
  const targetInput = params.path === undefined ? "." : str(params, "path")
  const { resolved: targetPath, display } = resolveTarget(params, targetInput)
  const include = params.include === undefined ? undefined : str(params, "include")
  const caseSensitive = params.caseSensitive !== false
  const literal = params.literal === true
  const rawLimit = int(params, "limit") ?? DEFAULT_GREP_LIMIT
  if (rawLimit < 1) throw new HelperError("limit must be 1 or greater", "EINVAL")
  const limit = Math.min(rawLimit, MAX_SEARCH_LIMIT)

  const stat = checkTargetAccess(targetPath, display, "grep")
  const rg = which("rg")
  if (!rg) throw new HelperError("ripgrep (rg) is required for sandboxed grep", "ENOENT")

  const args = ["--json", "--line-number", "--with-filename", "--color=never"]
  if (!caseSensitive) args.push("--ignore-case")
  if (literal) args.push("--fixed-strings")
  if (include) args.push("--glob", include)
  args.push("--", pattern, stat.isDirectory() ? "." : targetPath)

  const res = spawnSync(rg, args, {
    cwd: stat.isDirectory() ? targetPath : path.dirname(targetPath),
    encoding: "utf8",
    maxBuffer: MAX_RG_BUFFER,
  })
  if (res.error) throw res.error
  if (res.status !== 0 && res.status !== 1 && !(res.stdout && res.stdout.includes('"type":"match"'))) {
    const errText = (res.stderr ?? "").trim()
    if (errText.includes("Operation not permitted") || errText.includes("Permission denied")) {
      throw new HelperError(`Sandbox denied grep of ${display}: ${errText}`, "EPERM")
    }
    if (errText) throw new HelperError(errText, "EINVAL")
  }

  const all: GrepMatch[] = []
  let truncated = false
  for (const line of (res.stdout ?? "").split("\n")) {
    if (!line) continue
    let parsed: any
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed?.type !== "match") continue
    if (all.length >= limit) {
      truncated = true
      break
    }
    const rawFile: string | undefined = parsed.data?.path?.text
    const lineNum: number | undefined = parsed.data?.line_number
    const offset: number = typeof parsed.data?.absolute_offset === "number" ? parsed.data.absolute_offset : 0
    const rawText: string = parsed.data?.lines?.text ?? ""
    if (!rawFile || typeof lineNum !== "number") continue
    const baseDir = stat.isDirectory() ? targetPath : path.dirname(targetPath)
    const resolvedPath = path.isAbsolute(rawFile) ? rawFile : path.resolve(baseDir, rawFile)
    const text = rawText.length > MAX_LINE_LENGTH ? rawText.slice(0, MAX_LINE_LENGTH) + "..." : rawText
    const submatches = Array.isArray(parsed.data?.submatches)
      ? parsed.data.submatches.map((sm: any) => ({
          text: String(sm?.match?.text ?? ""),
          start: Number(sm?.start ?? 0),
          end: Number(sm?.end ?? 0),
        }))
      : []
    all.push({
      path: path.relative(root, resolvedPath) || ".",
      resolvedPath,
      line: lineNum,
      offset,
      text,
      submatches,
    })
  }

  return { matches: all, truncated }
}

function handle(method: string, params: Params): PingResult | ReadResult | EditResult | PlanResult | GlobResult | GrepResult {
  switch (method) {
    case "ping":
      return { pid: process.pid, cwd: process.cwd(), runtime: process.versions.bun ? "bun" : "node" }
    case "read":
      return read(params)
    case "edit":
      return edit(params)
    case "write":
      return write(params)
    case "patch":
      return patch(params)
    case "glob":
      return glob(params)
    case "grep":
      return grep(params)
    default:
      throw new HelperError(`unknown method ${method}`, "EINVAL")
  }
}

function describe(method: string, params: Params, error: unknown): { message: string; code?: string } {
  const err = error as NodeJS.ErrnoException
  const target = typeof params.path === "string" ? params.path : (err.path ?? method)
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
