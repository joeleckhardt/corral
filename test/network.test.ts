import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import {
  addDirEntries,
  addEntries,
  configFile,
  forgetDirEntries,
  forgetEntries,
  isConcreteHost,
  isLoopbackHost,
  isValidMcpName,
  loadPolicy,
  matchHost,
  mcpMode,
  nonoNetwork,
  normalizeExtraDir,
  overridesFile,
  projectOverridesFile,
  readLog,
  setMcpOverride,
  setOverride,
  setToolOverride,
  startApprovalServer,
  type Policy,
} from "../src/network.ts"
import { CorralError } from "../src/sandbox.ts"

// Short on purpose: the default temp dir would push socket paths over the 103 byte limit.
const scratch = fs.realpathSync(fs.mkdtempSync("/tmp/cn-"))
const saved = { config: process.env.XDG_CONFIG_HOME, state: process.env.XDG_STATE_HOME }
let n = 0

beforeEach(() => {
  process.env.XDG_CONFIG_HOME = path.join(scratch, `config${n}`)
  process.env.XDG_STATE_HOME = path.join(scratch, `state${n++}`)
})

afterAll(() => {
  for (const [name, value] of [["XDG_CONFIG_HOME", saved.config], ["XDG_STATE_HOME", saved.state]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  fs.rmSync(scratch, { recursive: true, force: true })
})

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
}

const policy = (extra: Partial<Policy> = {}): Policy => ({
  preset: "developer",
  allow: [],
  deny: [],
  unknown: "allow",
  localhost: true,
  readDirs: [],
  writeDirs: [],
  tools: {},
  mcp: {},
  credentials: {},
  execute: "ask",
  websearch: "allow",
  ...extra,
})

describe("isConcreteHost", () => {
  test("accepts hostnames and IPs, refuses patterns and junk", () => {
    for (const host of ["example.com", "localhost", "a_b-c.example.com", "10.0.0.1", "::1", "[::1]", "2001:db8::1"]) expect(isConcreteHost(host), host).toBe(true)
    for (const host of ["*", "*.example.com", "a.*.com", "a b", "a/b", "a:80", "", "a..b", ".a", "x".repeat(64) + ".com"]) expect(isConcreteHost(host), host).toBe(false)
  })
})

describe("loadPolicy", () => {
  test("defaults when neither file exists", () => {
    expect(loadPolicy()).toEqual(policy())
  })

  test("lists are unions (config first, deduped), scalars from the overrides win", () => {
    writeJson(configFile(), { preset: "minimal", allow: ["a.com", "b.com"], deny: ["x.com"], unknown: "deny", localhost: false })
    writeJson(overridesFile(), { allow: ["b.com", "c.com"], unknown: "ask" })
    expect(loadPolicy()).toEqual(policy({ preset: "minimal", allow: ["a.com", "b.com", "c.com"], deny: ["x.com"], unknown: "ask", localhost: false }))
  })

  test("per-project overrides layer on top of global overrides and stay isolated per root", () => {
    const projA = path.join(scratch, "proj-a")
    const projB = path.join(scratch, "proj-b")
    const extraRead = path.join(scratch, "shared-ro")
    const extraWrite = path.join(scratch, "shared-rw")
    fs.mkdirSync(extraRead, { recursive: true })
    fs.mkdirSync(extraWrite, { recursive: true })
    writeJson(configFile(), { preset: "minimal", allow: ["cfg.com"] })
    writeJson(overridesFile(), { allow: ["global.com"], unknown: "deny", localhost: true })
    addEntries("allow", ["only-a.com"], false, projA)
    setOverride("localhost", false, projA)
    setOverride("unknown", "allow", projA)
    addDirEntries("readDirs", [extraRead], projA)
    addDirEntries("writeDirs", [extraWrite], projA)
    setToolOverride("aws", "ask", projA)
    setToolOverride("glab", "allow")

    expect(loadPolicy(projA)).toEqual(
      policy({
        preset: "minimal",
        allow: ["cfg.com", "global.com", "only-a.com"],
        deny: [],
        unknown: "allow",
        localhost: false,
        readDirs: [extraRead],
        writeDirs: [extraWrite],
        tools: { glab: "allow", aws: "ask" },
      }),
    )
    expect(loadPolicy(projB)).toEqual(
      policy({
        preset: "minimal",
        allow: ["cfg.com", "global.com"],
        deny: [],
        unknown: "deny",
        localhost: true,
        tools: { glab: "allow" },
      }),
    )
    expect(fs.existsSync(projectOverridesFile(projA))).toBe(true)

    setOverride("localhost", null, projA)
    forgetEntries(["only-a.com"], projA)
    forgetDirEntries([extraRead, extraWrite], projA)
    setToolOverride("aws", null, projA)
    expect(loadPolicy(projA)).toMatchObject({ localhost: true, allow: ["cfg.com", "global.com"], readDirs: [], writeDirs: [], tools: { glab: "allow" } })
  })

  test("protected directories and invalid tool names are refused", () => {
    expect(() => addDirEntries("readDirs", ["/"])).toThrow(CorralError)
    expect(() => addDirEntries("writeDirs", [process.env.HOME!])).toThrow(CorralError)
    expect(() => addDirEntries("readDirs", [path.join(process.env.HOME!, ".ssh")])).toThrow(CorralError)
    expect(() => setToolOverride("bad name", "ask")).toThrow(CorralError)
    expect(() => setToolOverride("session", "allow")).toThrow(CorralError)
  })

  test("a symlinked config file is followed", () => {
    const real = path.join(scratch, "real-config.json")
    writeJson(real, { allow: ["linked.com"] })
    fs.mkdirSync(path.dirname(configFile()), { recursive: true })
    fs.symlinkSync(real, configFile())
    expect(loadPolicy().allow).toEqual(["linked.com"])
  })

  test("invalid files throw a CorralError naming the file", () => {
    const bad: unknown[] = [
      "not json",
      "[]",
      { preset: "bogus" },
      { preset: 1 },
      { allow: "a.com" },
      { allow: [""] },
      { allow: ["a b"] },
      { allow: ["https://example.com/path/*"] },
      { allow: ["example.com/path"] },
      { allow: ["exa*mple.com"] },
      { deny: ["example.com:443"] },
      { deny: ["a..com"] },
      { deny: [1] },
      { unknown: "maybe" },
      { localhost: "yes" },
      { surprise: true },
      " ".repeat(70 * 1024),
    ]
    for (const file of [configFile(), overridesFile()]) {
      for (const content of bad) {
        writeJson(file, content)
        expect(() => loadPolicy(), JSON.stringify(content)).toThrow(CorralError)
        expect(() => loadPolicy()).toThrow(file)
      }
      fs.rmSync(file)
    }
  })

  test("hostname patterns are accepted", () => {
    const allow = ["*", "*.example.com", "jenkins.*.ci.example.com", "Example.COM", "10.0.0.1", "::1", "[::1]", "my_host-1.local"]
    writeJson(configFile(), { allow, deny: allow })
    expect(loadPolicy().allow).toEqual(allow)
  })

  test("an unreadable file fails closed", () => {
    fs.mkdirSync(configFile(), { recursive: true })
    expect(() => loadPolicy()).toThrow(/cannot read/)
  })

  test("a dangling symlink, a FIFO and an oversized file fail closed", () => {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true })
    fs.symlinkSync(path.join(scratch, "nowhere.json"), configFile())
    expect(() => loadPolicy()).toThrow(/dangling symlink/)
    fs.rmSync(configFile())
    expect(spawnSync("mkfifo", [configFile()]).status).toBe(0)
    expect(() => loadPolicy()).toThrow(/not a regular file/)
    fs.rmSync(configFile())
    fs.writeFileSync(configFile(), " ".repeat(64 * 1024 + 1))
    expect(() => loadPolicy()).toThrow(/larger than/)
    fs.writeFileSync(configFile(), `{${" ".repeat(64 * 1024 - 2)}}`)
    expect(loadPolicy()).toEqual(policy())
  })
})

describe("mcp, execute and websearch", () => {
  test("defaults: servers are sandboxed, execute asks, websearch is allowed", () => {
    const loaded = loadPolicy()
    expect(loaded).toMatchObject({ mcp: {}, execute: "ask", websearch: "allow" })
    expect(mcpMode(loaded, "github")).toBe("sandbox")
    expect(mcpMode(loaded, "constructor")).toBe("sandbox")
  })

  test("layering: mcp merges per server, scalars take the most specific file", () => {
    const proj = path.join(scratch, "proj-mcp")
    writeJson(configFile(), { mcp: { a: "host", b: "deny" }, execute: "deny", websearch: "ask" })
    writeJson(overridesFile(), { mcp: { b: "sandbox" }, execute: "allow" })
    setMcpOverride("c", "deny", proj)
    setMcpOverride("a", "sandbox", proj)
    setOverride("websearch", "deny", proj)
    expect(loadPolicy()).toMatchObject({ mcp: { a: "host", b: "sandbox" }, execute: "allow", websearch: "ask" })
    expect(loadPolicy(proj)).toMatchObject({ mcp: { a: "sandbox", b: "sandbox", c: "deny" }, execute: "allow", websearch: "deny" })
    setMcpOverride("c", null, proj)
    setMcpOverride("a", null, proj)
    setOverride("websearch", null, proj)
    expect(fs.readFileSync(projectOverridesFile(proj), "utf8")).toBe("{}\n")
    expect(loadPolicy(proj)).toMatchObject({ mcp: { a: "host", b: "sandbox" }, websearch: "ask" })
  })

  test("setOverride and setMcpOverride persist and validate", () => {
    setOverride("execute", "deny")
    setMcpOverride("my-mcp", "host")
    expect(JSON.parse(fs.readFileSync(overridesFile(), "utf8"))).toEqual({ execute: "deny", mcp: { "my-mcp": "host" } })
    setMcpOverride("my-mcp", null)
    expect(JSON.parse(fs.readFileSync(overridesFile(), "utf8"))).toEqual({ execute: "deny" })
    expect(() => setOverride("execute", "maybe")).toThrow(CorralError)
    expect(() => setOverride("websearch", true)).toThrow(CorralError)
    expect(() => setMcpOverride("bad name", "deny")).toThrow(CorralError)
    expect(() => setMcpOverride("x", "ask" as any)).toThrow(CorralError)
  })

  test("invalid files fail closed", () => {
    for (const bad of [{ mcp: [] }, { mcp: { "a b": "deny" } }, { mcp: { a: "allow" } }, { execute: "sandbox" }, { websearch: 1 }]) {
      writeJson(overridesFile(), bad)
      expect(() => loadPolicy(), JSON.stringify(bad)).toThrow(CorralError)
    }
  })

  test("MCP names", () => {
    for (const name of ["rune", "my-mcp", "github", "a.b", "srv:1", "x@scope+y", "a_b"]) expect(isValidMcpName(name), name).toBe(true)
    for (const name of ["", " a", "a b", "-a", "a/b", "a".repeat(65)]) expect(isValidMcpName(name), name).toBe(false)
  })
})

describe("nonoNetwork", () => {
  const socket = "/s/x.sock"
  const backend = { corral: { type: "webhook", url: "unix:///s/x.sock", timeout_secs: 120 } }

  test("unknown allow: the approval backend grants, without a socket a wildcard does", () => {
    const p = policy({ allow: ["a.com"], deny: ["b.com"] })
    expect(nonoNetwork(p, socket)).toEqual({
      network_profile: "developer",
      allow_domain: ["a.com"],
      deny_domain: ["b.com"],
      open_port: [0],
      approval_backends: backend,
      approval_defaults: { backend: "corral" },
    })
    expect(nonoNetwork(p)).toEqual({ network_profile: "developer", allow_domain: ["a.com", "*"], deny_domain: ["b.com"], open_port: [0] })
  })

  test("unknown deny and ask: the backend decides, without a socket unknown hosts are denied", () => {
    for (const unknown of ["deny", "ask"] as const) {
      const p = policy({ unknown })
      expect(nonoNetwork(p, socket)).toMatchObject({ approval_backends: backend, approval_defaults: { backend: "corral" } })
      expect(nonoNetwork(p, socket).allow_domain).toBeUndefined()
      expect(nonoNetwork(p)).toEqual({ network_profile: "developer", open_port: [0] })
    }
  })

  test("localhost off denies loopback names in the proxy", () => {
    const loopback = ["localhost", "*.localhost", "127.0.0.1", "::1", "0.0.0.0"]
    expect(nonoNetwork(policy({ localhost: false, unknown: "deny", deny: ["b.com"] }))).toEqual({ network_profile: "developer", deny_domain: ["b.com", ...loopback] })
    expect(nonoNetwork(policy({ preset: "none", localhost: false, unknown: "deny", allow: ["a.com"] }))).toEqual({ allow_domain: ["a.com"], deny_domain: loopback })
    expect(nonoNetwork(policy({ localhost: true }))).not.toHaveProperty("deny_domain")
  })

  test("without a socket, a policy with no preset and no allow entry blocks the network (a deny list alone would leave the proxy unfiltered)", () => {
    const empty = { preset: "none", unknown: "deny" } as const
    expect(nonoNetwork(policy({ ...empty, localhost: false }))).toEqual({ block: true })
    expect(nonoNetwork(policy({ ...empty, unknown: "ask" }))).toEqual({ block: true, open_port: [0] })
    expect(nonoNetwork(policy({ ...empty, deny: ["x.com"] }))).toEqual({ block: true, open_port: [0] })
    expect(nonoNetwork(policy({ ...empty, localhost: false, deny: ["x.com"] }))).toEqual({ block: true })
    expect(nonoNetwork(policy({ ...empty, localhost: false }), socket)).not.toHaveProperty("block")
    expect(nonoNetwork(policy({ preset: "none", unknown: "allow", localhost: false }))).toEqual({ allow_domain: ["*"], deny_domain: expect.any(Array) })
  })
})

describe("normalizeExtraDir", () => {
  const home = fs.realpathSync(os.homedir())

  test("refuses credential directories and their children", () => {
    for (const rel of [".ssh", ".kube", ".config/gh", ".config/glab-cli", "Library/Keychains", ".docker", ".terraform.d"]) {
      expect(() => normalizeExtraDir(path.join(home, rel))).toThrow(/protected directory/)
      expect(() => normalizeExtraDir(path.join(home, rel, "sub"))).toThrow(/protected directory/)
    }
  })

  test("refuses a parent of a protected directory", () => {
    for (const rel of [".config", "Library"]) {
      expect(() => normalizeExtraDir(path.join(home, rel))).toThrow(/protected directory/)
    }
  })

  test("accepts an ordinary directory", () => {
    const dir = fs.mkdtempSync(path.join(scratch, "plain-"))
    expect(normalizeExtraDir(dir)).toBe(dir)
  })
})

describe("matchHost", () => {
  test("grammar: *, *.x for subdomains only, whole-label * for one label, case-insensitive, IPs", () => {
    expect(matchHost("*", "anything.com")).toBe(true)
    expect(matchHost("example.com", "EXAMPLE.com")).toBe(true)
    expect(matchHost("Example.com", "example.com")).toBe(true)
    expect(matchHost("example.com", "a.example.com")).toBe(false)
    expect(matchHost("example.com", "notexample.com")).toBe(false)
    expect(matchHost("*.example.com", "a.example.com")).toBe(true)
    expect(matchHost("*.example.com", "a.b.example.com")).toBe(true)
    expect(matchHost("*.example.com", "example.com")).toBe(false)
    expect(matchHost("*.example.com", "evilexample.com")).toBe(false)
    expect(matchHost("jenkins.*.ci.example.com", "jenkins.eu.ci.example.com")).toBe(true)
    expect(matchHost("jenkins.*.ci.example.com", "jenkins.a.b.ci.example.com")).toBe(false)
    expect(matchHost("jenkins.*.ci.example.com", "jenkins.ci.example.com")).toBe(false)
    expect(matchHost("a.com", "aXcom")).toBe(false)
    expect(matchHost("10.0.0.1", "10.0.0.1")).toBe(true)
    expect(matchHost("10.0.0.1", "10.0.0.11")).toBe(false)
    expect(matchHost("[::1]", "::1")).toBe(true)
    expect(matchHost("::1", "[::1]")).toBe(true)
  })

  test("loopback detection", () => {
    for (const host of ["localhost", "LOCALHOST", "a.localhost", "127.0.0.1", "127.1.2.3", "0.0.0.0", "::1", "[::1]", "::", "localhost.", "::ffff:127.0.0.1", "0x7f.1"]) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
    for (const host of ["example.com", "128.0.0.1", "10.0.0.1", "localhost.example.com", "2001:db8::1", "notlocalhost"]) {
      expect(isLoopbackHost(host), host).toBe(false)
    }
  })
})

describe("overrides", () => {
  test("allow and deny move entries between the lists, forget removes them", () => {
    addEntries("allow", ["a.com", "b.com"])
    addEntries("deny", ["b.com", "c.com"])
    expect(JSON.parse(fs.readFileSync(overridesFile(), "utf8"))).toEqual({ allow: ["a.com"], deny: ["b.com", "c.com"] })
    forgetEntries(["c.com", "a.com"])
    expect(loadPolicy()).toMatchObject({ allow: [], deny: ["b.com"] })
  })

  test("scalars are set, files are private, invalid entries are refused", () => {
    setOverride("unknown", "deny")
    setOverride("localhost", false)
    setOverride("preset", "none")
    expect(loadPolicy()).toMatchObject({ unknown: "deny", localhost: false, preset: "none" })
    expect(fs.statSync(overridesFile()).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(overridesFile())).mode & 0o777).toBe(0o700)
    expect(() => setOverride("unknown", "maybe")).toThrow(CorralError)
    expect(() => addEntries("allow", ["a b"])).toThrow(CorralError)
    expect(fs.readdirSync(path.dirname(overridesFile())).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("an override that would not fit is refused and the file is left alone", () => {
    setOverride("unknown", "deny")
    const before = fs.readFileSync(overridesFile(), "utf8")
    const many = Array.from({ length: 4000 }, (_, i) => `host-${i}.example.com`)
    expect(() => addEntries("allow", many)).toThrow(/larger than/)
    expect(fs.readFileSync(overridesFile(), "utf8")).toBe(before)
    expect(fs.readdirSync(path.dirname(overridesFile())).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})

describe("approval server", () => {
  const post = (socket: string, body: string) =>
    new Promise<any>((resolve, reject) => {
      const req = http.request({ socketPath: socket, method: "POST", path: "/" }, (res) => {
        let text = ""
        res.on("data", (chunk) => (text += chunk))
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }))
      })
      req.on("error", reject)
      req.end(body)
    })
  const request = (host: string) => JSON.stringify({ backend: "corral", request: { capability_type: "network", host, port: 443 } })

  test("decides from the current policy and logs every decision", async () => {
    const server = await startApprovalServer({ root: "/proj" })
    try {
      expect(fs.statSync(server.socket).mode & 0o777).toBe(0o600)
      expect((await post(server.socket, request("a.invalid"))).body).toEqual({ decision: "allow_session" })
      setOverride("unknown", "deny")
      expect((await post(server.socket, request("b.invalid"))).body).toEqual({ decision: "deny" })
      setOverride("unknown", "ask")
      expect((await post(server.socket, request("c.invalid"))).body).toEqual({ decision: "deny" })
      expect((await post(server.socket, "garbage")).body).toEqual({ decision: "deny" })
    } finally {
      await server.close()
    }
    expect(fs.existsSync(server.socket)).toBe(false)
    const log = readLog(10).map((line) => JSON.parse(line))
    expect(log.map(({ time, ...rest }) => rest)).toEqual([
      { kind: "network", root: "/proj", host: "a.invalid", port: 443, decision: "allow_session", mode: "allow" },
      { kind: "network", root: "/proj", host: "b.invalid", port: 443, decision: "deny", mode: "deny" },
      { kind: "network", root: "/proj", host: "c.invalid", port: 443, decision: "deny", mode: "ask" },
    ])
    expect(readLog(1)).toHaveLength(1)
  })

  test("ask answers are passed through, allow_once maps to nono's allow", async () => {
    setOverride("unknown", "ask")
    const answers: any[] = ["allow_once", "allow_session", undefined]
    const asked: any[] = []
    const server = await startApprovalServer({ root: "/proj", ask: async (r) => (asked.push(r), answers.shift()) })
    try {
      const decisions = []
      for (const host of ["a.invalid", "b.invalid", "c.invalid"]) decisions.push((await post(server.socket, request(host))).body.decision)
      expect(decisions).toEqual(["allow", "allow_session", "deny"])
      expect(asked[0]).toMatchObject({ root: "/proj", host: "a.invalid", port: 443 })
    } finally {
      await server.close()
    }
  })

  test("the current allow and deny lists win over the unknown mode, and localhost off denies loopback", async () => {
    writeJson(configFile(), { allow: ["*.ok.invalid", "both.invalid"], deny: ["*.bad.invalid", "both.invalid"], unknown: "deny" })
    const server = await startApprovalServer({ root: "/proj" })
    try {
      const decide = async (host: string) => (await post(server.socket, request(host))).body.decision
      expect(await decide("a.ok.invalid")).toBe("allow_session")
      expect(await decide("a.bad.invalid")).toBe("deny")
      expect(await decide("both.invalid")).toBe("deny")
      expect(await decide("other.invalid")).toBe("deny")
      setOverride("unknown", "allow")
      expect(await decide("other.invalid")).toBe("allow_session")
      expect(await decide("a.bad.invalid")).toBe("deny")
      expect(await decide("127.0.0.1")).toBe("allow_session")
      setOverride("localhost", false)
      for (const host of ["localhost", "x.localhost", "127.0.0.1", "127.0.0.2", "::1", "[::1]", "0.0.0.0", "::"]) expect(await decide(host), host).toBe("deny")
      addEntries("allow", ["127.0.0.2"])
      expect(await decide("127.0.0.2")).toBe("deny")
    } finally {
      await server.close()
    }
  })

  test("closing a server never removes another server's socket", async () => {
    const first = await startApprovalServer({ root: "/proj" })
    const second = await startApprovalServer({ root: "/proj" })
    expect(second.socket).not.toBe(first.socket)
    expect(path.basename(first.socket)).toMatch(/^[0-9a-f]{8}\.sock$/)
    fs.rmSync(first.socket)
    fs.symlinkSync(second.socket, first.socket)
    await first.close()
    expect(fs.existsSync(second.socket)).toBe(true)
    fs.rmSync(first.socket, { force: true })
    await second.close()
    expect(fs.existsSync(second.socket)).toBe(false)
  })

  test("an invalid policy denies, and an over-long socket path is refused", async () => {
    const server = await startApprovalServer({ root: "/proj" })
    try {
      writeJson(configFile(), "broken")
      expect((await post(server.socket, request("a.invalid"))).body).toEqual({ decision: "deny" })
    } finally {
      await server.close()
    }
    process.env.XDG_STATE_HOME = path.join(scratch, "x".repeat(100))
    await expect(startApprovalServer({ root: "/proj" })).rejects.toThrow(/too long/)
  })
})
