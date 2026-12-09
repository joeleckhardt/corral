import { randomBytes } from "node:crypto"
import {
  addEntries,
  configFile,
  forgetEntries,
  isConcreteHost,
  loadPolicy,
  overridesFile,
  readConfig,
  readLog,
  readOverrides,
  refusedBy,
  setOverride,
  type AskRequest,
  type AskResult,
} from "./network.ts"
import { CorralError } from "./sandbox.ts"
import { DECISIONS, type AskEvent, type Decision, type LogEntry, type PolicyResult } from "./rpc.ts"

export const ASK_TIMEOUT_MS = 60_000
const MAX_LOG = 500

type Emit = (name: "ask" | "settled", data: Record<string, unknown>) => Promise<void>

interface Pending {
  host: string
  expires: number
  settle(result: AskResult): void
}

/** Turns approval requests into `ask` events and waits for an `answer` (or the timeout, which denies). One instance per plugin location. */
export function createAsks(emit: Emit, timeoutMs = ASK_TIMEOUT_MS) {
  const pending = new Map<string, Pending>()
  let closed = false

  const ask = ({ root, host, port, signal }: AskRequest) =>
    new Promise<AskResult>((resolve) => {
      if (closed || signal?.aborted) return resolve(undefined)
      const id = randomBytes(8).toString("hex")
      const entry: Pending = {
        host,
        expires: Date.now() + timeoutMs,
        settle: (result) => {
          if (!pending.delete(id)) return
          clearTimeout(timer)
          resolve(result)
          emit("settled", { id, decision: result ?? "deny" }).catch(() => {})
        },
      }
      const timer = setTimeout(() => entry.settle(undefined), timeoutMs)
      pending.set(id, entry)
      signal?.addEventListener("abort", () => entry.settle(undefined), { once: true })
      const event: AskEvent = { id, root, host, port, expires: entry.expires }
      emit("ask", { ...event }).catch(() => entry.settle(undefined))
    })

  /** False when the id is unknown, already answered or expired. Throws a CorralError when the decision cannot be applied; the ask is then denied. */
  const answer = (id: string, decision: Decision): boolean => {
    const entry = pending.get(id)
    if (!entry) return false
    if (Date.now() > entry.expires) {
      entry.settle(undefined)
      return false
    }
    try {
      if ((decision === "always_allow" || decision === "always_deny") && !isConcreteHost(entry.host)) throw new CorralError("only a single host can be remembered")
      // A newer deny rule or a turned-off localhost wins over an approval that was waiting for the user.
      if (decision !== "deny" && decision !== "always_deny" && refusedBy(loadPolicy(), entry.host)) throw new CorralError(`${entry.host} is denied by the current policy`)
      if (decision === "always_allow") addEntries("allow", [entry.host], true)
      if (decision === "always_deny") addEntries("deny", [entry.host])
    } catch (error) {
      entry.settle(undefined)
      throw error
    }
    entry.settle(decision === "always_allow" ? "allow_session" : decision === "always_deny" ? "deny" : decision)
    return true
  }

  /** Denies what is still pending and everything asked afterwards. */
  const close = () => {
    closed = true
    for (const entry of [...pending.values()]) entry.settle(undefined)
  }
  return { ask, answer, close }
}

const snapshot = (): PolicyResult => ({
  configFile: configFile(),
  overridesFile: overridesFile(),
  config: readConfig(),
  overrides: readOverrides(),
  merged: loadPolicy(),
})

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CorralError("expected an object")
  return value as Record<string, unknown>
}

const hostList = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new CorralError("expected a list of hosts")
  return value
}

const SCALARS = ["preset", "unknown", "localhost"] as const

function update(input: unknown) {
  const patch = record(input)
  for (const key of Object.keys(patch)) {
    if (![...SCALARS, "add", "forget"].includes(key)) throw new CorralError(`unknown key "${key}"`)
  }
  for (const key of SCALARS) if (patch[key] !== undefined) setOverride(key, patch[key] as string | boolean)
  if (patch.add !== undefined) {
    const { list, hosts } = record(patch.add)
    if (list !== "allow" && list !== "deny") throw new CorralError(`"add.list" must be allow or deny`)
    addEntries(list, hostList(hosts))
  }
  if (patch.forget !== undefined) forgetEntries(hostList(patch.forget))
  return snapshot()
}

function log(input: unknown) {
  const count = record(input).count
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_LOG) throw new CorralError(`count must be an integer from 1 to ${MAX_LOG}`)
  const entries: LogEntry[] = []
  for (const line of readLog(count)) {
    try {
      entries.push(JSON.parse(line))
    } catch {}
  }
  return { entries }
}

type Fail<E> = { error(type: "invalid", message: string, data: Record<string, never>): E }

/** A CorralError becomes the declared `invalid` error, so the caller sees its message. */
const guarded =
  <E,>(run: (input: unknown) => object) =>
  async (input: unknown, context: Fail<E>): Promise<Record<string, unknown> | E> => {
    try {
      return run(input) as Record<string, unknown>
    } catch (error) {
      if (error instanceof CorralError) return context.error("invalid", error.message, {})
      throw error
    }
  }

export const createHandlers = (asks: Pick<ReturnType<typeof createAsks>, "answer">) => ({
  policy: async () => snapshot() as unknown as Record<string, unknown>,
  update: guarded(update),
  log: guarded(log),
  answer: guarded((input) => {
    const { id, decision } = record(input)
    if (typeof id !== "string" || !DECISIONS.includes(decision as Decision)) throw new CorralError("answer needs an id and a decision")
    return { ok: asks.answer(id, decision as Decision) }
  }),
})
