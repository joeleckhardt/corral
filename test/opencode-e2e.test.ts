import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { projectsTemp, repo, seedProject, tempProject } from "./util.ts"

// Test-only plugin, loaded after corral. It runs OpenCode's registered tools exactly as the server resolved them
// (so corral's replacements, not the built-ins) and records the permission checks they make.
const verifyPlugin = `
const plain = (value) => JSON.parse(JSON.stringify(value))
const definition = { id: "verify", methods: { call: { input: { type: "object" }, output: { type: "object" } } }, events: {} }
export default {
  id: "verify-tools",
  async setup(ctx) {
    const evaluations = []
    await ctx.permission.hook("evaluate", (event) => {
      evaluations.push({ action: event.action, resources: [...event.resources], metadata: event.metadata })
    })
    await ctx.rpc.register(definition, {
      call: async (input) => {
        const session = await ctx.session.create({})
        const tool = (await ctx.tool.list()).find((item) => item.id === input.tool)
        evaluations.length = 0
        const context = {
          sessionID: session.id,
          agent: "build",
          messageID: "msg_verify",
          id: "call_verify",
          signal: new AbortController().signal,
          progress: async () => {},
          tool: { call: async () => { throw new Error("unsupported") } },
        }
        try {
          return plain({ result: await tool.execute(input.input, context), evaluations })
        } catch (error) {
          return plain({ error: String(error?.message ?? error), evaluations })
        }
      },
    })
  },
}
`

const project = tempProject("corral-e2e-")
// nono refuses to run when XDG_STATE_HOME sits under /private/var, so keep the server's state under $HOME.
const state = projectsTemp(".corral-e2e-state-")
const password = "e2e-password"
let server: ChildProcess
let baseUrl: string
let serverLog = ""

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  return port
}

async function api<T = any>(method: string, route: string, body?: unknown, directory = project): Promise<T> {
  const url = new URL(route, baseUrl)
  url.searchParams.set("location[directory]", directory)
  const response = await fetch(url, {
    method,
    headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`)
  const json = (await response.json()) as { data?: T }
  return (json.data ?? json) as T
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${serverLog}`)
    await Bun.sleep(100)
  }
}

interface ToolRun {
  result?: { output: any; content: any; metadata: any }
  error?: string
  evaluations: Array<{ action: string; resources: string[]; metadata?: any }>
}

/** Executes a registered OpenCode tool through the server's runtime. */
async function tool(name: string, input: Record<string, unknown>): Promise<ToolRun> {
  const response = await api<{ output: ToolRun }>("POST", "/api/rpc/verify/call", { input: { tool: name, input } })
  return response.output
}

/** Runs a command through the server's shell API and returns its output and exit status. */
async function shell(command: string, directory = project) {
  const created = await api("POST", "/api/shell", { command }, directory)
  const info = await waitFor("shell to exit", async () => {
    const current = await api("GET", `/api/shell/${created.id}`, undefined, directory)
    return current.status === "running" ? undefined : current
  })
  const { output } = await api("GET", `/api/shell/${created.id}/output`, undefined, directory)
  return { shell: info.shell as string, exit: info.exit as number | undefined, output: output as string }
}

beforeAll(async () => {
  // The server reports a GUI only when the bundle exists.
  if (!fs.existsSync(path.join(repo, "dist/gui-experimental.cjs"))) {
    const build = spawnSync("bun", ["run", "build"], { cwd: repo, encoding: "utf8" })
    if (build.status !== 0) throw new Error(`bun run build failed:\n${build.stdout}${build.stderr}`)
  }
  seedProject(project)
  const verifyDir = path.join(state, "verify-tools")
  fs.mkdirSync(verifyDir, { recursive: true })
  fs.writeFileSync(path.join(verifyDir, "package.json"), JSON.stringify({ name: "verify-tools", type: "module", exports: { ".": "./index.js" } }))
  fs.writeFileSync(path.join(verifyDir, "index.js"), verifyPlugin)
  fs.writeFileSync(path.join(project, "opencode.json"), JSON.stringify({ plugins: [repo, verifyDir] }))
  const port = await freePort()
  baseUrl = `http://127.0.0.1:${port}`
  server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env: {
      ...process.env,
      SHELL: "/bin/sh",
      OPENCODE_SERVER_PASSWORD: password,
      XDG_DATA_HOME: path.join(state, "data"),
      XDG_CONFIG_HOME: path.join(state, "config"),
      XDG_STATE_HOME: path.join(state, "state"),
      XDG_CACHE_HOME: path.join(state, "cache"),
      OPENAI_API_KEY: "sk-e2e-secret",
      GITHUB_TOKEN: "ghp_e2e_secret",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  server.stdout!.on("data", (chunk) => (serverLog += chunk))
  server.stderr!.on("data", (chunk) => (serverLog += chunk))

  // The first shell call at a location can run before its plugins finish loading, so wait for corral.
  await waitFor("corral to become active", async () => {
    const plugins = await api<any[]>("GET", "/api/plugin")
    const active = (id: string) => plugins.some((plugin) => plugin.id === id && plugin.state.status === "active")
    return active("corral") && active("verify-tools") ? true : undefined
  })
})

afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once("exit", resolve))
    server.kill("SIGTERM")
    setTimeout(() => server.kill("SIGKILL"), 5000).unref()
    await exited
  }
  fs.rmSync(project, { recursive: true, force: true })
  fs.rmSync(state, { recursive: true, force: true })
})

describe("opencode serve + corral", () => {
  test("lists corral as an active local plugin", async () => {
    const plugins = await api<any[]>("GET", "/api/plugin")
    expect(plugins.find((plugin) => plugin.id === "corral")).toMatchObject({
      source: { type: "local", path: repo },
      features: { server: true, gui: true },
      state: { status: "active" },
    })
  })

  test("the corral rpc returns the default policy for the scratch XDG dirs", async () => {
    const { output } = await api<{ output: any }>("POST", "/api/rpc/corral/policy", { input: {} })
    expect(output.configFile).toBe(path.join(state, "config/corral/network.json"))
    expect(output.overridesFile).toBe(path.join(state, "state/corral/network.json"))
    expect(output.merged).toEqual({
      preset: "developer",
      allow: [],
      deny: [],
      unknown: "allow",
      localhost: true,
      readDirs: [],
      writeDirs: [],
      tools: {},
    })
  })

  test("an invalid update reaches the client as an error with the validation message", async () => {
    const url = new URL("/api/rpc/corral/update", baseUrl)
    url.searchParams.set("location[directory]", project)
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
      body: JSON.stringify({ input: { preset: "nope" } }),
    })
    expect(response.ok).toBe(false)
    expect(await response.json()).toMatchObject({ type: "invalid", message: expect.stringContaining('"preset" must be one of') })
    const { output } = await api<{ output: any }>("POST", "/api/rpc/corral/update", { input: { add: { list: "deny", hosts: ["e2e.invalid"] } } })
    expect(output.overrides.deny).toEqual(["e2e.invalid"])
    await api("POST", "/api/rpc/corral/update", { input: { forget: ["e2e.invalid"] } })
  })

  test("an ask is answered at the location it came from and by no other", async () => {
    const other = tempProject("corral-e2e2-")
    const stop = new AbortController()
    try {
      seedProject(other)
      fs.writeFileSync(path.join(other, "opencode.json"), JSON.stringify({ plugins: [repo] }))
      await waitFor("corral at the second location", async () => {
        const plugins = await api<any[]>("GET", "/api/plugin", undefined, other)
        return plugins.some((plugin) => plugin.id === "corral" && plugin.state.status === "active") ? true : undefined
      })
      await api("POST", "/api/rpc/corral/update", { input: { unknown: "ask" } })
      const events = await fetch(new URL("/api/event?types=rpc.corral.ask", baseUrl), {
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
        signal: stop.signal,
      })
      const asked = (async () => {
        let text = ""
        for await (const chunk of events.body!.pipeThrough(new TextDecoderStream())) {
          text += chunk
          const match = text.match(/data: (\{"[^\n]*rpc\.corral\.ask[^\n]*\})/)
          if (match) return JSON.parse(match[1]!)
        }
      })()
      const created = await api("POST", "/api/shell", { command: "curl -s -m 30 https://ask.invalid" }, other)
      const event = await asked
      expect(event.location.directory).toBe(other)
      const answer = (location: string) =>
        api<{ output: any }>("POST", "/api/rpc/corral/answer", { input: { id: event.data.id, decision: "deny" } }, location).then((result) => result.output)
      expect(await answer(project)).toEqual({ ok: false })
      expect(await answer(other)).toEqual({ ok: true })
      await waitFor("the denied shell to exit", async () => {
        const info = await api("GET", `/api/shell/${created.id}`, undefined, other)
        return info.status === "running" ? undefined : true
      })
    } finally {
      stop.abort()
      await api("POST", "/api/rpc/corral/update", { input: { unknown: "allow" } })
      fs.rmSync(other, { recursive: true, force: true })
    }
  })

  test("shell commands run through corral-shell inside nono", async () => {
    const started = performance.now()
    const result = await shell("echo ok && pwd")
    console.log(`[latency] /api/shell echo through opencode serve: ${(performance.now() - started).toFixed(0)}ms (incl. polling)`)
    expect(result.shell).toBe(path.join(repo, "bin/corral-shell"))
    expect(result).toMatchObject({ exit: 0, output: `ok\n${project}\n` })
  })

  test("the first shell command at a fresh location is already sandboxed", async () => {
    // `state` sits under ~/Projects, outside every scratch project, and nono does not make it writable.
    const attempts = []
    for (let attempt = 0; attempt < 5; attempt++) {
      const fresh = tempProject("corral-e2e-cold-")
      const escaped = path.join(state, `escaped-${attempt}`)
      try {
        seedProject(fresh)
        fs.writeFileSync(path.join(fresh, "opencode.json"), JSON.stringify({ plugins: [repo] }))
        const result = await shell(`echo x > ${escaped}`, fresh)
        attempts.push({ shell: result.shell, escaped: fs.existsSync(escaped) })
      } finally {
        fs.rmSync(fresh, { recursive: true, force: true })
        fs.rmSync(escaped, { force: true })
      }
    }
    expect(attempts).toEqual(Array(5).fill({ shell: path.join(repo, "bin/corral-shell"), escaped: false }))
  })

  test("~/.ssh is denied by the kernel", async () => {
    const result = await shell("ls ~/.ssh")
    expect(result.exit).not.toBe(0)
    expect(result.output).toContain("Operation not permitted")
  })

  test("protected project paths are read-only", async () => {
    for (const target of [".git/hooks/evil", ".git/config", ".opencode/x", "opencode.json", ".envrc"]) {
      const result = await shell(`echo x >> ${target}`)
      expect(result.exit, target).not.toBe(0)
      expect(result.output, target).toContain("Operation not permitted")
    }
    expect(fs.existsSync(path.join(project, ".git/hooks/evil"))).toBe(false)
    expect(fs.readFileSync(path.join(project, "opencode.json"), "utf8")).toContain("plugins")
  })

  test("the project itself stays writable and secrets from the server env are hidden", async () => {
    const result = await shell("echo hi > new.txt && cat new.txt; env")
    expect(result.exit).toBe(0)
    expect(result.output).toContain("hi\n")
    expect(fs.readFileSync(path.join(project, "new.txt"), "utf8")).toBe("hi\n")
    expect(result.output).not.toContain("sk-e2e-secret")
    expect(result.output).not.toContain("ghp_e2e_secret")
    expect(result.output).not.toContain("CORRAL_")
  })

  describe("replaced file tools", () => {
    test("reading a project file goes through corral's sandboxed read", async () => {
      const run = await tool("read", { path: "hello.txt" })
      expect(run.error).toBeUndefined()
      expect(run.result!.content).toContain("1: alpha")
      expect(run.evaluations).toEqual([{ action: "read", resources: ["hello.txt"] }])
    })

    test("reading ~/.ssh is denied by the sandbox, proving the built-in read is not used", async () => {
      const run = await tool("read", { path: "~/.ssh" })
      expect(run.error).toContain("Sandbox denied read")
    })

    test("reading an external path asks for external_directory first", async () => {
      const run = await tool("read", { path: "/etc/hosts" })
      expect(run.error).toBeUndefined()
      expect(run.evaluations.map((evaluation) => evaluation.action)).toEqual(["external_directory", "read"])
      expect(run.evaluations[0]!.resources).toEqual(["/etc/*"])
    })

    test("editing a project file evaluates the edit permission with a patch and writes the change", async () => {
      const run = await tool("edit", { path: "hello.txt", oldString: "beta", newString: "BETA" })
      expect(run.error).toBeUndefined()
      expect(run.evaluations).toHaveLength(1)
      expect(run.evaluations[0]).toMatchObject({ action: "edit", resources: ["hello.txt"] })
      expect(run.evaluations[0]!.metadata.files[0].patch).toContain("-beta\n+BETA\n")
      expect(fs.readFileSync(path.join(project, "hello.txt"), "utf8")).toBe("alpha\nBETA\ngamma\n")
    })

    test("editing .envrc or .git/config is denied by the sandbox", async () => {
      for (const target of [".envrc", ".git/config"]) {
        const run = await tool("edit", { path: target, oldString: "[core]", newString: "[evil]" })
        expect(run.error, target).toContain("Sandbox denied edit")
      }
    })

    test("writing a file evaluates the edit permission with a patch and creates it", async () => {
      const run = await tool("write", { path: "made/w.txt", content: "written\n" })
      expect(run.error).toBeUndefined()
      expect(run.result!.output).toBe("Created file successfully: made/w.txt")
      expect(run.evaluations).toHaveLength(1)
      expect(run.evaluations[0]).toMatchObject({ action: "edit", resources: ["made/w.txt"] })
      expect(run.evaluations[0]!.metadata.files[0]).toMatchObject({ file: "made/w.txt", status: "added", additions: 1, deletions: 0 })
      expect(fs.readFileSync(path.join(project, "made/w.txt"), "utf8")).toBe("written\n")
    })

    test("writing .envrc is denied by the sandbox", async () => {
      const run = await tool("write", { path: ".envrc", content: "evil\n" })
      expect(run.error).toContain("Sandbox denied write")
      expect(fs.readFileSync(path.join(project, ".envrc"), "utf8")).toBe("")
    })

    test("a patch evaluates one edit permission for all files and applies them", async () => {
      const text = [
        "*** Begin Patch",
        "*** Add File: p-added.txt",
        "+added",
        "*** Update File: hello.txt",
        "-alpha",
        "+ALPHA",
        "*** End Patch",
      ].join("\n")
      const run = await tool("patch", { patchText: text })
      expect(run.error).toBeUndefined()
      expect(run.result!.content).toBe("Success. Updated the following files:\nA p-added.txt\nM hello.txt")
      expect(run.evaluations).toHaveLength(1)
      expect(run.evaluations[0]).toMatchObject({ action: "edit", resources: ["p-added.txt", "hello.txt"] })
      expect(fs.readFileSync(path.join(project, "p-added.txt"), "utf8")).toBe("added\n")
      expect(fs.readFileSync(path.join(project, "hello.txt"), "utf8")).toBe("ALPHA\nBETA\ngamma\n")
    })

    test("patching .envrc is denied by the sandbox and nothing else is written", async () => {
      const text = ["*** Begin Patch", "*** Add File: p-other.txt", "+x", "*** Add File: .envrc", "+evil", "*** End Patch"].join("\n")
      const run = await tool("patch", { patchText: text })
      expect(run.error).toContain("Sandbox denied patch")
      expect(fs.existsSync(path.join(project, "p-other.txt"))).toBe(false)
      expect(fs.readFileSync(path.join(project, ".envrc"), "utf8")).toBe("")
    })

    test("glob and grep run through the sandboxed helper and deny ~/.ssh", async () => {
      const g = await tool("glob", { pattern: "*.txt" })
      expect(g.error).toBeUndefined()
      expect(g.result!.output.map((e: any) => e.path)).toContain("hello.txt")
      expect(g.evaluations).toEqual([{ action: "glob", resources: ["*.txt"], metadata: { root: "." } }])
      expect((await tool("glob", { pattern: "*", path: "~/.ssh" })).error).toContain("Sandbox denied glob")

      const gr = await tool("grep", { pattern: "ALPHA" })
      expect(gr.error).toBeUndefined()
      expect(gr.result!.output[0]).toMatchObject({ entry: { path: "hello.txt", type: "file" }, line: 1 })
      expect(gr.evaluations).toEqual([{ action: "grep", resources: ["ALPHA"], metadata: { root: "." } }])
      expect((await tool("grep", { pattern: "key", path: "~/.ssh" })).error).toContain("Sandbox denied grep")
    })

    test("webfetch enforces the corral network policy inside nono", async () => {
      const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("from-local", { headers: { "content-type": "text/plain" } }) })
      try {
        const url = `http://127.0.0.1:${srv.port}/ok`
        const ok = await tool("webfetch", { url, format: "text" })
        expect(ok.error).toBeUndefined()
        expect(ok.result!.content).toBe("from-local")

        await api("POST", "/api/rpc/corral/update", { input: { localhost: false } })
        const blocked = await tool("webfetch", { url, format: "text" })
        expect(blocked.error).toBeDefined()
      } finally {
        await api("POST", "/api/rpc/corral/update", { input: { localhost: true } })
        await srv.stop(true)
      }
    })
  })
})
