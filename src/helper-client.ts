import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import readline from "node:readline"
import { loadPolicy } from "./network.ts"
import { resolveRuntime } from "./runtime.ts"
import { buildNonoCommand, CorralError, scrubEnv, type SandboxOptions } from "./sandbox.ts"

const STDERR_TAIL = 4096

export class HelperError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

interface Pending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  cleanup: () => void
}

interface Running {
  child: ChildProcessWithoutNullStreams
  pending: Map<number, Pending>
  stderr: string
  profilePath: string
}

interface Response {
  id: number
  ok: boolean
  result?: unknown
  error?: { message: string; code?: string }
}

function parseResponse(line: string): Response | undefined {
  try {
    const value = JSON.parse(line)
    if (typeof value === "object" && value !== null && typeof value.id === "number" && typeof value.ok === "boolean") return value
  } catch {}
  return undefined
}

/** One long-running helper per root, started lazily inside nono and restarted after a crash. */
export class HelperClient {
  private running?: Running
  private starting?: Promise<Running>
  private nextId = 1
  private disposed = false

  constructor(
    private readonly root: string,
    private readonly options: SandboxOptions = {},
  ) {}

  private buildCommand() {
    const runtime = resolveRuntime()
    const policy = loadPolicy(this.root)
    const nono = buildNonoCommand({
      root: this.root,
      command: runtime.command,
      args: runtime.args,
      // OpenCode Desktop's bundled CLI lives under ~/Library/Application Support, which is not readable by default.
      readFiles: [runtime.command],
      readDirs: policy.readDirs,
      writeDirs: policy.writeDirs,
      network: { block: true },
      options: this.options,
    })
    return { runtime, nono }
  }

  private start(precomputed?: ReturnType<HelperClient["buildCommand"]>): Promise<Running> {
    this.starting ??= Promise.resolve().then(() => {
      const { runtime, nono } = precomputed ?? this.buildCommand()
      // Secrets stay out of the helper; BUN_BE_BUN is the one thing the runtime needs.
      const env = { ...scrubEnv(process.env), ...runtime.env, TMPDIR: nono.tmpDir }
      const child = spawn(nono.bin, nono.args, { cwd: nono.root, env, stdio: ["pipe", "pipe", "pipe"] })
      const running: Running = { child, pending: new Map(), stderr: "", profilePath: nono.profilePath }

      const fail = (reason: string) => {
        if (this.running === running) this.running = undefined
        const error = new CorralError(`${reason}${running.stderr ? `\n${running.stderr.trim()}` : ""}`)
        for (const entry of running.pending.values()) {
          entry.cleanup()
          entry.reject(error)
        }
        running.pending.clear()
      }
      child.stderr.on("data", (chunk: Buffer) => {
        running.stderr = (running.stderr + chunk.toString()).slice(-STDERR_TAIL)
      })
      readline.createInterface({ input: child.stdout }).on("line", (line) => {
        const message = parseResponse(line)
        if (!message) {
          fail("corral helper sent a malformed response")
          this.retire(running)
          return
        }
        const entry = running.pending.get(message.id)
        if (!entry) return
        running.pending.delete(message.id)
        entry.cleanup()
        if (message.ok) entry.resolve(message.result)
        else entry.reject(new HelperError(message.error?.message ?? "helper error", message.error?.code))
      })
      child.on("error", (error) => fail(`corral helper failed to start: ${error.message}`))
      child.on("close", (code, signal) => fail(`corral helper exited unexpectedly (${signal ?? `code ${code}`})`))
      child.stdin.on("error", () => {})

      this.running = running
      return running
    })
    return this.starting.finally(() => {
      this.starting = undefined
    })
  }

  /** Kills a helper that can no longer be trusted to answer; the next call starts a fresh one. */
  private retire(running: Running): void {
    if (this.running === running) this.running = undefined
    if (running.child.exitCode !== null || running.child.signalCode !== null) return
    running.child.kill("SIGTERM")
    setTimeout(() => running.child.kill("SIGKILL"), 2000).unref()
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.disposed) throw new CorralError("corral helper has been disposed")
    // Re-evaluate the profile if extra directories changed; restart the helper transparently if so.
    let running = this.running
    if (running && running.pending.size === 0) {
      const next = this.buildCommand()
      if (next.nono.profilePath !== running.profilePath) {
        this.retire(running)
        running = await this.start(next)
      }
    }
    running ??= await this.start()
    if (this.disposed) {
      this.retire(running)
      throw new CorralError("corral helper has been disposed")
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const signal = options.signal
      if (signal?.aborted) return reject(new CorralError(`${method} was aborted`))
      const timer = setTimeout(() => {
        settle(new CorralError(`corral helper timed out on ${method}`))
        this.retire(running)
      }, options.timeoutMs ?? 30_000)
      const onAbort = () => settle(new CorralError(`${method} was aborted`))
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
      }
      const settle = (error: Error) => {
        running.pending.delete(id)
        cleanup()
        reject(error)
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      running.pending.set(id, { resolve, reject, cleanup })
      running.child.stdin.write(JSON.stringify({ id, method, params }) + "\n", (error) => {
        if (error) settle(new CorralError(`corral helper is not accepting requests: ${error.message}`))
      })
    })
  }

  /** Test hook: the helper's pid, once started. */
  get pid(): number | undefined {
    return this.running?.child.pid
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const starting = this.starting
    const running = this.running ?? (starting ? await starting.catch(() => undefined) : undefined)
    this.running = undefined
    if (!running || running.child.exitCode !== null || running.child.signalCode !== null) return
    const closed = new Promise<void>((resolve) => running.child.once("close", () => resolve()))
    running.child.kill("SIGTERM")
    const killer = setTimeout(() => running.child.kill("SIGKILL"), 2000)
    await closed
    clearTimeout(killer)
  }
}
