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
