import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createAsks, createHandlers } from "../src/desktop.ts"
import { addEntries, overridesFile, projectOverridesFile, readLog, setOverride, startApprovalServer, type ApprovalServer } from "../src/network.ts"
import { CorralError } from "../src/sandbox.ts"
import type { AskEvent } from "../src/rpc.ts"

const scratch = fs.realpathSync(fs.mkdtempSync("/tmp/cr-"))
const saved = { config: process.env.XDG_CONFIG_HOME, state: process.env.XDG_STATE_HOME }
let n = 0

beforeEach(() => {
  process.env.XDG_CONFIG_HOME = path.join(scratch, `config${n}`)
  process.env.XDG_STATE_HOME = path.join(scratch, `state${n++}`)
  setOverride("unknown", "ask")
})

afterAll(() => {
  for (const [name, value] of [["XDG_CONFIG_HOME", saved.config], ["XDG_STATE_HOME", saved.state]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  fs.rmSync(scratch, { recursive: true, force: true })
})

const post = (socket: string, host: string) =>
  new Promise<string>((resolve, reject) => {
    const req = http.request({ socketPath: socket, method: "POST", path: "/" }, (res) => {
      let text = ""
      res.on("data", (chunk) => (text += chunk))
      res.on("end", () => resolve(JSON.parse(text).decision))
    })
    req.on("error", reject)
    req.end(JSON.stringify({ request: { host, port: 443 } }))
  })

async function setup(timeoutMs?: number) {
  const events: { name: string; data: any }[] = []
  const asks = createAsks(async (name, data) => void events.push({ name, data }), timeoutMs)
  const server = await startApprovalServer({ root: "/proj", ask: asks.ask })
  const asked = (index = 0) => events.filter((event) => event.name === "ask")[index]?.data as AskEvent | undefined
  const waitAsk = async (index = 0) => {
    while (!asked(index)) await Bun.sleep(5)
    return asked(index)!
  }
  return { events, asks, server, waitAsk }
}

const closeAll = async (...servers: ApprovalServer[]) => {
  for (const server of servers) await server.close()
}

const context = { error: (type: string, message: string, data: unknown) => ({ type, message, data }) } as any

describe("ask and answer", () => {
  test("each decision resolves the pending request, always_* write the overrides", async () => {
    const { events, asks, server, waitAsk } = await setup()
    try {
      const cases = [
        ["allow_once", "allow"],
        ["allow_session", "allow_session"],
        ["allow_project", "allow_session"],
        ["always_allow", "allow_session"],
        ["deny", "deny"],
        ["deny_project", "deny"],
        ["always_deny", "deny"],
      ] as const
      for (const [i, [decision, expected]] of cases.entries()) {
        const host = `h${i}.invalid`
        const result = post(server.socket, host)
        const ask = await waitAsk(i)
        expect(ask).toMatchObject({ root: "/proj", host, port: 443 })
        expect(ask.expires).toBeGreaterThan(Date.now())
        expect(asks.answer(ask.id, decision)).toBe(true)
        expect(await result).toBe(expected)
        expect(events.at(-1)).toMatchObject({ name: "settled", data: { id: ask.id } })
        expect(asks.answer(ask.id, decision)).toBe(false)
      }
      expect(JSON.parse(fs.readFileSync(overridesFile(), "utf8"))).toMatchObject({ allow: ["h3.invalid"], deny: ["h6.invalid"] })
      expect(JSON.parse(fs.readFileSync(projectOverridesFile("/proj"), "utf8"))).toMatchObject({ allow: ["h2.invalid"], deny: ["h5.invalid"] })
    } finally {
      await closeAll(server)
    }
  })

  test("an unanswered ask times out as a deny", async () => {
    const { events, server } = await setup(30)
    try {
      expect(await post(server.socket, "slow.invalid")).toBe("deny")
      expect(events.map((event) => event.name)).toEqual(["ask", "settled"])
      expect(events[1]!.data.decision).toBe("deny")
    } finally {
      await closeAll(server)
    }
  })

  test("an answer after the expiry is refused and denies", async () => {
    const { asks, server, waitAsk } = await setup()
    try {
      const result = post(server.socket, "late.invalid")
      const ask = await waitAsk()
      const now = spyOn(Date, "now").mockReturnValue(ask.expires + 1)
      try {
        expect(asks.answer(ask.id, "allow_once")).toBe(false)
      } finally {
        now.mockRestore()
      }
      expect(await result).toBe("deny")
    } finally {
      await closeAll(server)
    }
  })

  test("a webhook request that goes away cancels its ask", async () => {
    const { events, asks, server, waitAsk } = await setup()
    try {
      const req = http.request({ socketPath: server.socket, method: "POST", path: "/" })
      req.on("error", () => {})
      req.end(JSON.stringify({ request: { host: "gone.invalid", port: 443 } }))
      const ask = await waitAsk()
      req.destroy()
      while (!events.some((event) => event.name === "settled")) await Bun.sleep(5)
      expect(events.at(-1)!.data).toEqual({ id: ask.id, decision: "deny" })
      expect(asks.answer(ask.id, "allow_once")).toBe(false)
    } finally {
      await closeAll(server)
    }
  })

  test("a newer deny rule wins over a pending approval", async () => {
    const { asks, server, waitAsk } = await setup()
    try {
      for (const [i, decision] of (["allow_once", "allow_session", "always_allow"] as const).entries()) {
        const host = `n${i}.invalid`
        const result = post(server.socket, host)
        const ask = await waitAsk(i)
        addEntries("deny", [host])
        expect(() => asks.answer(ask.id, decision)).toThrow(/denied by the current policy/)
        expect(await result).toBe("deny")
        expect(JSON.parse(fs.readFileSync(overridesFile(), "utf8")).deny).toContain(host)
        expect(JSON.parse(fs.readFileSync(overridesFile(), "utf8")).allow ?? []).not.toContain(host)
      }
    } finally {
      await closeAll(server)
    }
  })

  test("a pending approval is denied once localhost is turned off", async () => {
    const { asks, server, waitAsk } = await setup()
    try {
      const result = post(server.socket, "127.0.0.1")
      const ask = await waitAsk()
      setOverride("localhost", false)
      expect(() => asks.answer(ask.id, "allow_once")).toThrow(CorralError)
      expect(await result).toBe("deny")
    } finally {
      await closeAll(server)
    }
  })

  test("requested hosts that are not a single host are denied without asking", async () => {
    const { events, server } = await setup()
    try {
      for (const host of ["*", "*.example.com", "a b", "a/b", "exa*mple.com"]) expect(await post(server.socket, host)).toBe("deny")
      expect(events).toEqual([])
      expect(readLog(10).map((line) => JSON.parse(line).mode)).toEqual(["invalid", "invalid", "invalid", "invalid", "invalid"])
    } finally {
      await closeAll(server)
    }
  })

  test("always_allow and always_deny refuse a host that is not a single host", async () => {
    const events: any[] = []
    const asks = createAsks(async (name, data) => void events.push({ name, data }))
    for (const decision of ["always_allow", "always_deny"] as const) {
      const result = asks.ask({ kind: "network", root: "/proj", host: "*", port: 443 })
      const { id } = events.findLast((event) => event.name === "ask").data
      expect(() => asks.answer(id, decision)).toThrow(CorralError)
      expect(await result).toBeUndefined()
    }
    expect(fs.existsSync(overridesFile()) ? JSON.parse(fs.readFileSync(overridesFile(), "utf8")) : {}).toEqual({ unknown: "ask" })
  })

  test("tool asks remember execute and websearch decisions, and refuse other tools or a newer deny", async () => {
    const events: any[] = []
    const asks = createAsks(async (name, data) => void events.push({ name, data }))
    const ask = (command: string) => {
      const result = asks.ask({ kind: "tool", root: "/proj", command, args: ["q"] })
      return { result, event: events.findLast((event) => event.name === "ask").data as AskEvent }
    }
    const cases = [
      ["websearch", "always_allow", "allow_session", { websearch: "allow" }],
      ["websearch", "always_deny", "deny", { websearch: "deny" }],
      ["execute", "always_allow", "allow_session", { websearch: "deny", execute: "allow" }],
      ["execute", "allow_once", "allow_once", { websearch: "deny", execute: "allow" }],
    ] as const
    for (const [command, decision, expected, stored] of cases) {
      const { result, event } = ask(command)
      expect(event).toMatchObject({ kind: "tool", root: "/proj", command, args: ["q"] })
      expect(asks.answer(event.id, decision)).toBe(true)
      expect(await result).toBe(expected)
      expect(JSON.parse(fs.readFileSync(overridesFile(), "utf8"))).toMatchObject(stored)
    }

    const project = ask("websearch")
    expect(asks.answer(project.event.id, "deny_project")).toBe(true)
    expect(JSON.parse(fs.readFileSync(projectOverridesFile("/proj"), "utf8"))).toEqual({ websearch: "deny" })
    expect(await project.result).toBe("deny")

    const denied = ask("execute")
    setOverride("execute", "deny", "/proj")
    expect(() => asks.answer(denied.event.id, "allow_session")).toThrow(/denied by the current policy/)
    expect(await denied.result).toBeUndefined()

    const other = ask("bash")
    expect(() => asks.answer(other.event.id, "always_allow")).toThrow(CorralError)
    expect(await other.result).toBeUndefined()
  })

  test("closing denies what is pending and everything asked afterwards", async () => {
    const { asks, events, server, waitAsk } = await setup()
    try {
      const a = post(server.socket, "a.invalid")
      await waitAsk()
      asks.close()
      expect(await a).toBe("deny")
      expect(events.at(-1)!.name).toBe("settled")
      expect(await post(server.socket, "b.invalid")).toBe("deny")
      expect(events.filter((event) => event.name === "ask")).toHaveLength(1)
    } finally {
      await closeAll(server)
    }
  })

  test("instances do not resolve each other's ids", async () => {
    const first = await setup()
    const second = await setup()
    try {
      const a = post(first.server.socket, "a.invalid")
      const askA = await first.waitAsk()
      expect(second.asks.answer(askA.id, "allow_session")).toBe(false)
      expect(await createHandlers(second.asks).answer({ id: askA.id, decision: "allow_session" }, context)).toEqual({ ok: false })
      expect(first.asks.answer(askA.id, "allow_session")).toBe(true)
      expect(await a).toBe("allow_session")
    } finally {
      await closeAll(first.server, second.server)
    }
  })
})

describe("rpc handlers", () => {
  const handlers = createHandlers(createAsks(async () => {}), "/proj")

  test("policy, update and log", async () => {
    const initial: any = await handlers.policy({}, context)
    expect(initial.root).toBe("/proj")
    expect(initial.merged).toEqual({
      preset: "developer",
      allow: [],
      deny: [],
      unknown: "ask",
      localhost: true,
      readDirs: [],
      writeDirs: [],
      tools: {},
      mcp: {},
      credentials: {},
      execute: "ask",
      websearch: "allow",
    })
    expect(initial.overrides).toEqual({ unknown: "ask" })
    expect(initial.projectOverrides).toEqual({})
    expect(Array.isArray(initial.toolPresets)).toBe(true)
    const updated: any = await handlers.update({ preset: "minimal", add: { list: "allow", hosts: ["a.com", "b.com"] } }, context)
    expect(updated.overrides).toEqual({ unknown: "ask", preset: "minimal", allow: ["a.com", "b.com"] })
    expect(((await handlers.update({ add: { list: "deny", hosts: ["a.com"] }, localhost: false }, context)) as any).overrides).toEqual({
      unknown: "ask",
      preset: "minimal",
      localhost: false,
      allow: ["b.com"],
      deny: ["a.com"],
    })
    const projUpdated: any = await handlers.update(
      { scope: "project", localhost: true, add: { list: "allow", hosts: ["proj.com"] } },
      context,
    )
    expect(projUpdated.projectOverrides).toEqual({ localhost: true, allow: ["proj.com"] })
    expect(projUpdated.merged).toMatchObject({ localhost: true, allow: ["b.com", "proj.com"] })
    const projReset: any = await handlers.update({ scope: "project", localhost: null, forget: ["proj.com"] }, context)
    expect(projReset.projectOverrides).toEqual({ allow: [] })
    expect(projReset.merged.localhost).toBe(false)
    expect(((await handlers.update({ forget: ["a.com", "b.com"] }, context)) as any).overrides.deny).toEqual([])
    expect(await handlers.log({ count: 5 }, context)).toEqual({ entries: [] })
  })

  test("update sets execute, websearch and mcp modes and validates them", async () => {
    const changes: number[] = []
    const h = createHandlers(createAsks(async () => {}), "/proj", { servers: () => [{ name: "gh", type: "local" }], changed: () => void changes.push(1) })
    const result: any = await h.update({ execute: "deny", websearch: "ask", setMcp: { name: "gh", mode: "host" } }, context)
    expect(result.overrides).toMatchObject({ execute: "deny", websearch: "ask", mcp: { gh: "host" } })
    expect(result.merged).toMatchObject({ execute: "deny", websearch: "ask", mcp: { gh: "host" } })
    expect(result.mcpServers).toEqual([{ name: "gh", type: "local" }])
    expect(changes).toHaveLength(1)
    const project: any = await h.update({ scope: "project", setMcp: { name: "gh", mode: "deny" }, execute: "allow" }, context)
    expect(project.projectOverrides).toEqual({ execute: "allow", mcp: { gh: "deny" } })
    expect(project.merged).toMatchObject({ execute: "allow", mcp: { gh: "deny" } })
    const reset: any = await h.update({ setMcp: { name: "gh", mode: null }, execute: null, websearch: null }, context)
    expect(reset.overrides).toEqual({ unknown: "ask" })
    for (const bad of [{ execute: "sandbox" }, { setMcp: { name: "gh", mode: "ask" } }, { setMcp: { name: "bad name", mode: "deny" } }, { setMcp: { name: 1, mode: null } }]) {
      expect(await h.update(bad, context)).toMatchObject({ type: "invalid" })
    }
  })

  test("update applies to the latest overrides, not a snapshot", async () => {
    await handlers.update({ add: { list: "allow", hosts: ["a.com"] } }, context)
    addEntries("allow", ["b.com"])
    expect(((await handlers.update({ add: { list: "allow", hosts: ["c.com"] } }, context)) as any).overrides.allow).toEqual(["a.com", "b.com", "c.com"])
  })

  test("command approvals resolve via the webhook and persist per project or globally", async () => {
    const { asks, server, waitAsk } = await setup()
    const postCmd = (command: string, args: string[]) =>
      new Promise<string>((resolve, reject) => {
        const req = http.request({ socketPath: server.socket, method: "POST", path: "/" }, (res) => {
          let text = ""
          res.on("data", (chunk) => (text += chunk))
          res.on("end", () => resolve(JSON.parse(text).decision))
        })
        req.on("error", reject)
        req.end(JSON.stringify({ request: { capability_type: "command", command, args } }))
      })
    try {
      const h = createHandlers(asks, "/proj")
      await h.update({ scope: "project", setTool: { name: "aws", mode: "ask" } }, context)
      const pending = postCmd("aws", ["aws", "s3", "ls"])
      const ask = await waitAsk()
      expect(ask).toMatchObject({ kind: "command", root: "/proj", command: "aws", args: ["aws", "s3", "ls"] })
      expect(asks.answer(ask.id, "allow_project")).toBe(true)
      expect(await pending).toBe("allow_session")
      expect(JSON.parse(fs.readFileSync(projectOverridesFile("/proj"), "utf8")).tools).toEqual({ aws: "allow" })
    } finally {
      await closeAll(server)
    }
  })

  test("invalid input becomes an invalid error carrying the message", async () => {
    for (const bad of [{ preset: "nope" }, { add: { list: "allow", hosts: ["a b"] } }, { add: { list: "x", hosts: [] } }, { bogus: 1 }, { allow: ["a.com"] }, null]) {
      expect(await handlers.update(bad, context)).toMatchObject({ type: "invalid", message: expect.any(String), data: {} })
    }
    expect(await handlers.update({ preset: "nope" }, context)).toMatchObject({ message: expect.stringContaining("preset") })
    expect(await handlers.log({ count: 0 }, context)).toMatchObject({ type: "invalid" })
    expect(await handlers.answer({ id: "x", decision: "maybe" }, context)).toMatchObject({ type: "invalid" })
    expect(await handlers.answer({ id: "nope", decision: "deny" }, context)).toEqual({ ok: false })
  })
})
