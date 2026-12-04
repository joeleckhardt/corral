const CONTEXT = 3
const MAX_CELLS = 25_000_000
const MAX_PATCH_BYTES = 256 * 1024

export interface UnifiedDiff {
  patch: string
  additions: number
  deletions: number
}

type Op = { kind: " " | "-" | "+"; line: string }

// Lines keep their terminator so a missing final newline shows up as a change.
function split(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function diffLines(a: string[], b: string[]): Op[] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const ops: Op[] = a.slice(0, start).map((line) => ({ kind: " ", line }))
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)

  if (midA.length * midB.length > MAX_CELLS) {
    midA.forEach((line) => ops.push({ kind: "-", line }))
    midB.forEach((line) => ops.push({ kind: "+", line }))
  } else {
    const n = midA.length
    const m = midB.length
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i]![j] = midA[i] === midB[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: " ", line: midA[i++]! })
        j++
      } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
        ops.push({ kind: "-", line: midA[i++]! })
      } else {
        ops.push({ kind: "+", line: midB[j++]! })
      }
    }
    while (i < n) ops.push({ kind: "-", line: midA[i++]! })
    while (j < m) ops.push({ kind: "+", line: midB[j++]! })
  }

  a.slice(endA).forEach((line) => ops.push({ kind: " ", line }))
  return ops
}

/** Unified diff in the same shape as OpenCode's own `edit` metadata (jsdiff `createPatch`). */
export function unifiedDiff(file: string, before: string, after: string): UnifiedDiff {
  const ops = diffLines(split(before), split(after))
  const header = `Index: ${file}\n${"=".repeat(67)}\n--- ${file}\n+++ ${file}\n`
  let additions = 0
  let deletions = 0
  const changed: number[] = []
  ops.forEach((op, index) => {
    if (op.kind === "+") additions++
    if (op.kind === "-") deletions++
    if (op.kind !== " ") changed.push(index)
  })
  if (changed.length === 0) return { patch: header, additions, deletions }

  // Group changes whose context would overlap into one hunk.
  const groups: Array<[number, number]> = []
  for (const index of changed) {
    const last = groups[groups.length - 1]
    if (last && index - last[1] <= 2 * CONTEXT + 1) last[1] = index
    else groups.push([index, index])
  }

  // Line numbers (1-based) of each op in the old and new file.
  const oldLine: number[] = []
  const newLine: number[] = []
  let o = 1
  let n = 1
  for (const op of ops) {
    oldLine.push(o)
    newLine.push(n)
    if (op.kind !== "+") o++
    if (op.kind !== "-") n++
  }

  let patch = header
  for (const [first, last] of groups) {
    if (patch.length > MAX_PATCH_BYTES) break
    const from = Math.max(0, first - CONTEXT)
    const to = Math.min(ops.length - 1, last + CONTEXT)
    const slice = ops.slice(from, to + 1)
    const oldCount = slice.filter((op) => op.kind !== "+").length
    const newCount = slice.filter((op) => op.kind !== "-").length
    const oldStart = oldCount === 0 ? oldLine[from]! - 1 : oldLine[from]!
    const newStart = newCount === 0 ? newLine[from]! - 1 : newLine[from]!
    patch += `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n`
    for (const op of slice) {
      patch += op.kind + (op.line.endsWith("\n") ? op.line : `${op.line}\n\\ No newline at end of file\n`)
    }
  }
  if (patch.length > MAX_PATCH_BYTES) patch = patch.slice(0, MAX_PATCH_BYTES) + "\n... (diff truncated)\n"
  return { patch, additions, deletions }
}
