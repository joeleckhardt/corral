export interface PingResult {
  pid: number
  cwd: string
  runtime: string
}

export interface DirectoryReadResult {
  type: "directory"
  resolvedPath: string
  entries: string[]
  offset: number
  next?: number
  truncated: boolean
}

export interface MediaReadResult {
  type: "media"
  resolvedPath: string
  mime: string
  name: string
  dataUri: string
}

export interface TextReadResult {
  type: "text"
  resolvedPath: string
  content: string
  lines: string[]
  startLine: number
  endLine: number
  totalLines: number
  next?: number
  truncated: boolean
}

export type ReadResult = DirectoryReadResult | MediaReadResult | TextReadResult

export interface EditResult {
  resolvedPath: string
  relativePath: string
  replacements: number
  patch: string
  additions: number
  deletions: number
  hash: string
}

export interface PlanFile {
  resolvedPath: string
  relativePath: string
  status: "added" | "modified" | "deleted"
  patch: string
  additions: number
  deletions: number
}

/** Result of `write` and `patch`; `hashes` (by resolved path) go back with the commit. `paths` are every path touched, in order. */
export interface PlanResult {
  files: PlanFile[]
  paths: string[]
  hashes: Record<string, string>
}

export interface GlobEntry {
  path: string
  resolvedPath: string
  type: "file" | "directory"
}

export interface GlobResult {
  entries: GlobEntry[]
  truncated: boolean
}

export interface GrepSubmatch {
  text: string
  start: number
  end: number
}

export interface GrepMatch {
  path: string
  resolvedPath: string
  line: number
  offset: number
  text: string
  submatches: GrepSubmatch[]
}

export interface GrepResult {
  matches: GrepMatch[]
  truncated: boolean
}

export interface WebfetchResult {
  contentType: string
  output: string
}
