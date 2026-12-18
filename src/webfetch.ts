import { spawn } from "node:child_process"
import { loadPolicy, nonoNetwork } from "./network.ts"
import { resolveRuntime } from "./runtime.ts"
import { buildNonoCommand, CorralError, packageRoot, scrubEnv, type SandboxOptions } from "./sandbox.ts"
import type { WebfetchResult } from "./types.ts"

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const DEFAULT_TIMEOUT_SECS = 30
const MAX_TIMEOUT_SECS = 120
const STDERR_TAIL = 4096

export interface WebfetchInput {
  url: string
  format?: "text" | "markdown" | "html"
  timeout?: number
}

const ACCEPT: Record<"text" | "markdown" | "html", string> = {
  markdown: "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1",
  text: "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1",
  html: "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1",
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return ENTITIES[body.toLowerCase()] ?? match
  })
}

function stripNoise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
}

export function htmlToText(html: string): string {
  return decodeEntities(stripNoise(html).replace(/<[^>]+>/g, ""))
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export function htmlToMarkdown(html: string): string {
  let text = stripNoise(html)
  text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
    const clean = htmlToText(inner).replace(/\s+/g, " ")
    return clean ? `\n\n${"#".repeat(Number(level))} ${clean}\n\n` : "\n\n"
  })
  text = text.replace(/<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_, code: string) => {
    return `\n\n\`\`\`\n${decodeEntities(code.replace(/<[^>]+>/g, "")).trimEnd()}\n\`\`\`\n\n`
  })
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, code: string) => `\`${decodeEntities(code.replace(/<[^>]+>/g, ""))}\``)
  text = text.replace(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_, d: string, s: string, u: string, inner: string) => {
    const href = decodeEntities(d ?? s ?? u ?? "")
    const label = htmlToText(inner).replace(/\s+/g, " ")
    if (!label) return href
    return href ? `[${label}](${href})` : label
  })
  text = text.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag: string, inner: string) => {
    const clean = htmlToText(inner)
    return clean ? `**${clean}**` : ""
  })
  text = text.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag: string, inner: string) => {
    const clean = htmlToText(inner)
    return clean ? `*${clean}*` : ""
  })
  text = text.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner: string) => {
    const clean = htmlToText(inner).replace(/\s+/g, " ")
    return clean ? `\n- ${clean}` : ""
  })
  text = text.replace(/<br\s*\/?>/gi, "\n")
  text = text.replace(/<\/(p|div|section|article|header|footer|nav|main|aside|tr|blockquote|ul|ol|table|dl|dd|dt)>/gi, "\n\n")
  text = text.replace(/<hr\s*\/?>/gi, "\n\n---\n\n")
  text = text.replace(/<[^>]+>/g, "")
  return decodeEntities(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function isTextContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]!.trim().toLowerCase()
  if (!mime) return true
  if (mime.startsWith("text/")) return true
  return (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/xhtml+xml" ||
    mime === "application/javascript" ||
    mime === "application/ecmascript" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  )
}

async function readLimitedBytes(response: Response, limit: number): Promise<Uint8Array> {
  const lengthHeader = response.headers.get("content-length")
  if (lengthHeader && Number(lengthHeader) > limit) {
    throw new Error(`Response too large (exceeds ${limit} bytes)`)
  }
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) throw new Error(`Response too large (exceeds ${limit} bytes)`)
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Runs inside nono via `corral webfetch`: reads JSON request from stdin, writes JSON result to stdout. */
export async function runWebfetchWorker(): Promise<void> {
  const raw = await new Promise<string>((resolve, reject) => {
    let data = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk: string) => (data += chunk))
    process.stdin.on("end", () => resolve(data))
    process.stdin.on("error", reject)
  })
  const respond = (payload: unknown) => {
    process.stdout.write(JSON.stringify(payload) + "\n")
  }
  try {
    const input = JSON.parse(raw) as WebfetchInput
    if (typeof input?.url !== "string" || (!input.url.startsWith("http://") && !input.url.startsWith("https://"))) {
      throw new Error("URL must start with http:// or https://")
    }
    const format: "text" | "markdown" | "html" =
      input.format === "text" || input.format === "html" || input.format === "markdown" ? input.format : "markdown"
    const timeoutSecs = Math.min(
      Math.max(typeof input.timeout === "number" && Number.isFinite(input.timeout) && input.timeout > 0 ? input.timeout : DEFAULT_TIMEOUT_SECS, 1),
      MAX_TIMEOUT_SECS,
    )
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutSecs * 1000)
    let response: Response
    try {
      response = await fetch(input.url, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; corral-webfetch/1.0)",
          Accept: ACCEPT[format],
          "Accept-Language": "en-US,en;q=0.9",
        },
      })
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      throw new Error(`Request failed with status code: ${response.status}`)
    }
    const contentType = response.headers.get("content-type") ?? ""
    if (!isTextContentType(contentType)) {
      throw new Error(`Unable to fetch ${input.url}: unsupported content type ${contentType}`)
    }
    const bytes = await readLimitedBytes(response, MAX_RESPONSE_BYTES)
    const text = new TextDecoder("utf-8").decode(bytes)
    const isHtml = contentType.toLowerCase().includes("text/html") || contentType.toLowerCase().includes("application/xhtml+xml")
    const output = isHtml ? (format === "markdown" ? htmlToMarkdown(text) : format === "text" ? htmlToText(text) : text) : text
    respond({ ok: true, result: { contentType, output } satisfies WebfetchResult })
  } catch (error) {
    respond({ ok: false, error: (error as Error)?.message ?? String(error) })
  }
}

/** Runs `corral webfetch` inside nono with the current network policy and optional approval socket. */
export async function runSandboxedWebfetch(input: {
  root: string
  request: WebfetchInput
  approvalSocket?: string
  options?: SandboxOptions
  signal?: AbortSignal
}): Promise<WebfetchResult> {
  const { url } = input.request
  if (typeof url !== "string" || (!url.startsWith("http://") && !url.startsWith("https://"))) {
    throw new CorralError("URL must start with http:// or https://")
  }
  const runtime = resolveRuntime(["webfetch"])
  const nono = buildNonoCommand({
    root: input.root,
    command: runtime.command,
    args: runtime.args,
    readFiles: [runtime.command],
    network: nonoNetwork(loadPolicy(input.root), input.approvalSocket),
    rootAccess: "none",
    options: input.options,
  })
  const env = { ...scrubEnv(process.env), ...runtime.env, TMPDIR: nono.tmpDir }

  const timeoutSecs = Math.min(
    Math.max(
      typeof input.request.timeout === "number" && Number.isFinite(input.request.timeout) && input.request.timeout > 0
        ? input.request.timeout
        : DEFAULT_TIMEOUT_SECS,
      1,
    ),
    MAX_TIMEOUT_SECS,
  )
  // Allow extra headroom beyond the fetch timeout for an interactive approval prompt.
  const wallMs = (timeoutSecs + 130) * 1000

  return new Promise<WebfetchResult>((resolve, reject) => {
    if (input.signal?.aborted) return reject(new CorralError("webfetch was aborted"))
    const child = spawn(nono.bin, nono.args, { cwd: packageRoot, env, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", onAbort)
      fn()
    }
    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill("SIGTERM")
      setTimeout(() => child.kill("SIGKILL"), 2000).unref()
    }
    const onAbort = () => {
      kill()
      finish(() => reject(new CorralError("webfetch was aborted")))
    }
    const timer = setTimeout(() => {
      kill()
      finish(() => reject(new CorralError("webfetch timed out")))
    }, wallMs)
    input.signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL)
    })
    child.stdin.on("error", () => {})
    child.on("error", (error) => finish(() => reject(new CorralError(`webfetch failed to start nono: ${error.message}`))))
    child.on("close", (code, signal) => {
      finish(() => {
        const line = stdout.trim().split("\n").pop()
        if (line) {
          try {
            const parsed = JSON.parse(line) as { ok?: boolean; result?: WebfetchResult; error?: string }
            if (parsed.ok && parsed.result) return resolve(parsed.result)
            if (parsed.ok === false) return reject(new CorralError(parsed.error || "webfetch failed"))
          } catch {}
        }
        const detail = stderr.trim()
        reject(new CorralError(`webfetch failed (${signal ?? `code ${code}`})${detail ? `: ${detail}` : ""}`))
      })
    })
    child.stdin.end(JSON.stringify(input.request))
  })
}
