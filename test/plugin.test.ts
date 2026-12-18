import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import plugin from "../src/index.ts"
import { addEntries, readLog, setMcpOverride, setOverride } from "../src/network.ts"
import { configDir, stateDir } from "../src/xdg.ts"
import { projectsTemp, repo, seedProject, tempProject } from "./util.ts"

// Outside the real ~/.config/corral, and outside /private, where nono refuses to keep its state.
const xdg = projectsTemp(".corral-xdg-")
const saved = { config: process.env.XDG_CONFIG_HOME, state: process.env.XDG_STATE_HOME }
process.env.XDG_CONFIG_HOME = path.join(xdg, "c")
process.env.XDG_STATE_HOME = path.join(xdg, "s")
const root = tempProject("corral-plugin-")
const file = (name: string) => path.join(root, name)

type Tool = { execute: (input: any, context: any) => Promise<any> }
const tools: Record<string, Tool> = Object.fromEntries(
  ["read", "edit", "write", "patch", "glob", "grep", "webfetch"].map((id) => [id, { execute: async () => "builtin" }]),
)
const asserts: any[] = []
let shellHook: (event: any) => void
let rejectPermission: Error | undefined
let socket: string
let cleanup: (() => Promise<void> | void) | void
const rpc = { registered: [] as any[], disposed: 0, events: [] as { name: string; data: any }[] }
let mcpTransform: (editor: any) => void
let mcpReloads = 0
let toolHook: (event: any) => Promise<void>
const mcpHooksDisposed = { transform: 0, tool: 0 }

const ctx: any = {
  location: { directory: root },
  options: {},
  shell: { hook: async (_name: string, callback: any) => ((shellHook = callback), { dispose: async () => {} }) },
  tool: {
    transform: async (callback: any) => (callback({ update: (id: string, fn: any) => tools[id] && fn(tools[id]) }), { dispose: async () => {} }),
    list: async () => Object.keys(tools).map((id) => ({ id })),
    hook: async (_name: string, callback: any) => ((toolHook = callback), { dispose: async () => void mcpHooksDisposed.tool++ }),
  },
  mcp: {
    transform: async (callback: any) => ((mcpTransform = callback), { dispose: async () => void mcpHooksDisposed.transform++ }),
    reload: async () => void mcpReloads++,
  },
  rpc: {
    register: async (definition: any, handlers: any) => {
      rpc.registered.push({ definition, handlers })
      return { events: { emit: async (name: string, data: any) => void rpc.events.push({ name, data }) }, dispose: async () => void rpc.disposed++ }
    },
  },
  permission: {
    assert: async (input: any) => {
      asserts.push({ ...input, contentAtAssert: fs.readFileSync(file("hello.txt"), "utf8"), existsAtAssert: fs.existsSync(file("new")) })
      if (rejectPermission) throw rejectPermission
    },
  },
}
const context = { sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1", signal: new AbortController().signal }

beforeAll(async () => {
  seedProject(root)
  cleanup = await plugin.setup(ctx)
})

afterAll(async () => {
  const disposed = rpc.disposed
  const hooks = { ...mcpHooksDisposed }
  await cleanup?.()
  expect(rpc.disposed).toBe(disposed + 1)
  expect(mcpHooksDisposed).toEqual({ transform: hooks.transform + 1, tool: hooks.tool + 1 })
  expect(fs.existsSync(socket)).toBe(false)
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(xdg, { recursive: true, force: true })
  for (const [name, value] of [["XDG_CONFIG_HOME", saved.config], ["XDG_STATE_HOME", saved.state]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe("shell hook", () => {
  test("points the shell at the wrapper and hands over the root and real shell", () => {
    const event = { shell: "/bin/zsh", env: { PATH: "/bin", OPENAI_API_KEY: "k", MY_SECRET: "s", KEEP: "1" } as Record<string, string | undefined> }
    shellHook(event)
    expect(event.shell).toBe(path.join(repo, "bin/corral-shell"))
    expect(event.env).toEqual({
      PATH: "/bin",
      KEEP: "1",
      CORRAL_ROOT: root,
      CORRAL_REAL_SHELL: "/bin/zsh",
      CORRAL_CONFIG_DIR: configDir(),
      CORRAL_STATE_DIR: stateDir(),
      CORRAL_APPROVAL_SOCKET: event.env.CORRAL_APPROVAL_SOCKET!,
    })
    socket = event.env.CORRAL_APPROVAL_SOCKET!
    expect(fs.statSync(socket).isSocket()).toBe(true)
  })
})

describe("desktop rpc", () => {
  test("registers the corral definition with all its methods", () => {
    expect(rpc.registered).toHaveLength(1)
    const { definition, handlers } = rpc.registered[0]
    expect(definition.id).toBe("corral")
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(definition.methods).sort())
  })
})

describe("shell hook environment", () => {
  test("policy paths and the socket are always the plugin's own", () => {
    const forged = { CORRAL_APPROVAL_SOCKET: "/tmp/evil.sock", CORRAL_STATE_DIR: "/tmp/evil-state", CORRAL_CONFIG_DIR: "/tmp/evil-config" }
    const event = { shell: "/bin/zsh", env: { ...forged } as Record<string, string | undefined> }
    shellHook(event)
    expect(event.env.CORRAL_APPROVAL_SOCKET).toBe(socket)
    expect(event.env.CORRAL_STATE_DIR).toBe(stateDir())
    expect(event.env.CORRAL_CONFIG_DIR).toBe(configDir())
  })
})

describe("read", () => {
  test("asks permission with the project-relative path and formats text like the built-in tool", async () => {
    asserts.length = 0
    const result = await tools.read!.execute({ path: "hello.txt", offset: 2, limit: 1 }, context)
    expect(asserts[0]).toMatchObject({ action: "read", resources: ["hello.txt"], save: ["hello.txt"], sessionID: "ses_1", agent: "build" })
    expect(result).toEqual({
      output: { type: "text", offset: 2, next: 3, content: "beta" },
      content: `Read file ${file("hello.txt")}, lines 2-2\n2: beta\n(showing lines 2-2 of 3; use offset=3 to read more)`,
      metadata: { truncated: true },
    })
  })

  test("directories", async () => {
    fs.mkdirSync(file("d"), { recursive: true })
    fs.writeFileSync(file("d/x.txt"), "")
    const result = await tools.read!.execute({ path: "d" }, context)
    expect(result).toEqual({
      output: { type: "directory", entries: ["x.txt"] },
      content: `Read directory ${file("d")}, entries 1-1\nx.txt`,
      metadata: { truncated: false },
    })
  })

  test("media", async () => {
    fs.writeFileSync(file("p.png"), Buffer.from([1, 2, 3]))
    const result = await tools.read!.execute({ path: "p.png" }, context)
    const uri = "data:image/png;base64,AQID"
    expect(result.output).toEqual({ type: "media", mime: "image/png", name: "p.png", uri })
    expect(result.content).toEqual([{ type: "file", uri, mime: "image/png", name: "p.png" }])
  })

  test("sandbox denials surface as readable tool errors", async () => {
    await expect(tools.read!.execute({ path: "/etc/../Users" }, context)).rejects.toMatchObject({ _tag: "Tool.Error" })
    await expect(tools.read!.execute({ path: path.join(process.env.HOME!, ".ssh") }, context)).rejects.toThrow(/Sandbox denied read/)
  })

  test("a rejected permission stops the read", async () => {
    rejectPermission = new Error("denied by rule")
    try {
      await expect(tools.read!.execute({ path: "hello.txt" }, context)).rejects.toThrow("denied by rule")
    } finally {
      rejectPermission = undefined
    }
  })
})

describe("external directories", () => {
  test("read and edit ask for external_directory first when the target is outside the project", async () => {
    asserts.length = 0
    await tools.read!.execute({ path: "/etc/hosts" }, context)
    expect(asserts.map((a) => a.action)).toEqual(["external_directory", "read"])
    expect(asserts[0]).toMatchObject({ resources: ["/etc/*"], save: ["/etc/*"], sessionID: "ses_1", agent: "build" })

    asserts.length = 0
    await expect(tools.edit!.execute({ path: "/etc/hosts", oldString: "a", newString: "b" }, context)).rejects.toThrow(/Sandbox denied/)
    expect(asserts.map((a) => a.action)).toEqual(["external_directory"])

    asserts.length = 0
    await expect(tools.read!.execute({ path: "~/.ssh" }, context)).rejects.toThrow(/Sandbox denied read/)
    expect(asserts[0]).toMatchObject({ action: "external_directory", resources: [path.join(process.env.HOME!, "*")] })
  })

  test("a denied external_directory permission stops the call before the helper runs", async () => {
    rejectPermission = new Error("external denied")
    try {
      asserts.length = 0
      await expect(tools.edit!.execute({ path: "/etc/hosts", oldString: "a", newString: "b" }, context)).rejects.toThrow("external denied")
      expect(asserts).toHaveLength(1)
    } finally {
      rejectPermission = undefined
    }
  })

  test("paths inside the project (including the root itself) never ask", async () => {
    asserts.length = 0
    await tools.read!.execute({ path: "hello.txt" }, context)
    await tools.read!.execute({ path: "." }, context)
    expect(asserts.map((a) => a.action)).toEqual(["read", "read"])
  })
})

describe("edit", () => {
  test("plans in the sandbox, asks permission with the diff before writing, then writes", async () => {
    asserts.length = 0
    const result = await tools.edit!.execute({ path: "hello.txt", oldString: "beta", newString: "BETA" }, context)
    expect(asserts).toHaveLength(1)
    expect(asserts[0].contentAtAssert).toBe("alpha\nbeta\ngamma\n")
    expect(asserts[0]).toMatchObject({ action: "edit", resources: ["hello.txt"], save: ["hello.txt"] })
    const [diff] = asserts[0].metadata.files
    expect(diff).toMatchObject({ file: "hello.txt", status: "modified", additions: 1, deletions: 1 })
    expect(diff.patch).toContain("-beta\n+BETA\n")
    expect(fs.readFileSync(file("hello.txt"), "utf8")).toBe("alpha\nBETA\ngamma\n")
    expect(result.output).toBe("Edited hello.txt (1 replacement)")
    expect(result.metadata.files[0]).toEqual({ ...diff })
  })

  test("a rejected permission leaves the file untouched", async () => {
    rejectPermission = new Error("user said no")
    try {
      await expect(tools.edit!.execute({ path: "hello.txt", oldString: "alpha", newString: "ALPHA" }, context)).rejects.toThrow("user said no")
    } finally {
      rejectPermission = undefined
    }
    expect(fs.readFileSync(file("hello.txt"), "utf8")).toBe("alpha\nBETA\ngamma\n")
  })

  test("match problems and sandbox denials are tool errors, not permission prompts", async () => {
    asserts.length = 0
    await expect(tools.edit!.execute({ path: "hello.txt", oldString: "zzz", newString: "y" }, context)).rejects.toThrow(/not found/)
    expect(asserts).toHaveLength(0)
    await expect(tools.edit!.execute({ path: ".envrc", oldString: "", newString: "x" }, context)).rejects.toThrow(/Sandbox denied edit/)
    expect(fs.readFileSync(file(".envrc"), "utf8")).toBe("")
  })
})

describe("write", () => {
  test("creates a file with parent directories after asking permission with the diff", async () => {
    asserts.length = 0
    const result = await tools.write!.execute({ path: "new/n.txt", content: "hi\n" }, context)
    expect(asserts).toHaveLength(1)
    expect(asserts[0].existsAtAssert).toBe(false)
    expect(asserts[0]).toMatchObject({ action: "edit", resources: ["new/n.txt"], save: ["new/n.txt"], sessionID: "ses_1", agent: "build" })
    const [diff] = asserts[0].metadata.files
    expect(diff).toMatchObject({ file: "new/n.txt", status: "added", additions: 1, deletions: 0 })
    expect(diff.patch).toContain("+hi\n")
    expect(asserts[0].metadata.files).toHaveLength(1)
    expect(fs.readFileSync(file("new/n.txt"), "utf8")).toBe("hi\n")
    expect(result).toEqual({ output: "Created file successfully: new/n.txt" })
  })

  test("overwriting an existing file is reported as modified", async () => {
    asserts.length = 0
    const result = await tools.write!.execute({ path: "new/n.txt", content: "bye\n" }, context)
    expect(asserts[0].metadata.files[0]).toMatchObject({ file: "new/n.txt", status: "modified", additions: 1, deletions: 1 })
    expect(result).toEqual({ output: "Wrote file successfully: new/n.txt" })
    expect(fs.readFileSync(file("new/n.txt"), "utf8")).toBe("bye\n")
  })

  test("a rejected permission writes nothing", async () => {
    rejectPermission = new Error("user said no")
    try {
      await expect(tools.write!.execute({ path: "rejected/r.txt", content: "x" }, context)).rejects.toThrow("user said no")
    } finally {
      rejectPermission = undefined
    }
    expect(fs.existsSync(file("rejected"))).toBe(false)
  })

  test("external targets ask external_directory first, then the sandbox refuses the write", async () => {
    asserts.length = 0
    await expect(tools.write!.execute({ path: "/etc/corral-test", content: "x" }, context)).rejects.toThrow(/Sandbox denied/)
    expect(asserts.map((a) => a.action)).toEqual(["external_directory", "edit"])
    expect(asserts[0]).toMatchObject({ resources: ["/etc/*"], save: ["/etc/*"] })
  })

  test("protected paths are denied by the sandbox", async () => {
    await expect(tools.write!.execute({ path: ".envrc", content: "x" }, context)).rejects.toThrow(/Sandbox denied/)
    expect(fs.readFileSync(file(".envrc"), "utf8")).toBe("")
  })
})

describe("patch", () => {
  const wrap = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")

  test("one edit permission for the whole patch, then every file is written", async () => {
    fs.writeFileSync(file("a.txt"), "a1\na2\n")
    fs.writeFileSync(file("del.txt"), "bye\n")
    fs.writeFileSync(file("mv.txt"), "m\n")
    asserts.length = 0
    const result = await tools.patch!.execute(
      {
        patchText: wrap(
          "*** Add File: added.txt",
          "+x",
          "*** Update File: a.txt",
          "-a1",
          "+A1",
          "*** Delete File: del.txt",
          "*** Update File: mv.txt",
          "*** Move to: moved.txt",
          "+n",
        ),
      },
      context,
    )
    expect(asserts).toHaveLength(1)
    const resources = ["added.txt", "a.txt", "del.txt", "mv.txt", "moved.txt"]
    expect(asserts[0]).toMatchObject({ action: "edit", resources, save: resources })
    const { files, filepath, diff } = asserts[0].metadata
    expect(filepath).toBe(resources.join(", "))
    expect(diff).toBe(files.map((f: any) => f.patch).join("\n"))
    expect(files.map((f: any) => [f.file, f.status, f.additions, f.deletions])).toEqual([
      ["added.txt", "added", 1, 0],
      ["a.txt", "modified", 1, 1],
      ["del.txt", "deleted", 0, 1],
      ["moved.txt", "modified", 1, 0],
    ])
    expect(result).toEqual({
      output: {},
      content: "Success. Updated the following files:\nA added.txt\nM a.txt\nD del.txt\nM moved.txt",
      metadata: { files },
    })
    expect(fs.readFileSync(file("added.txt"), "utf8")).toBe("x\n")
    expect(fs.readFileSync(file("a.txt"), "utf8")).toBe("A1\na2\n")
    expect(fs.existsSync(file("del.txt"))).toBe(false)
    expect(fs.existsSync(file("mv.txt"))).toBe(false)
    expect(fs.readFileSync(file("moved.txt"), "utf8")).toBe("m\nn\n")
  })

  test("verification errors are tool errors before any permission prompt", async () => {
    asserts.length = 0
    await expect(tools.patch!.execute({ patchText: wrap("*** Update File: a.txt", "-nomatch", "+x") }, context)).rejects.toThrow(
      "patch verification failed: Failed to find expected lines in a.txt:\nnomatch",
    )
    await expect(tools.patch!.execute({ patchText: "bad" }, context)).rejects.toMatchObject({ _tag: "Tool.Error" })
    expect(asserts).toHaveLength(0)
  })

  test("a rejected permission leaves files untouched", async () => {
    rejectPermission = new Error("user said no")
    try {
      await expect(
        tools.patch!.execute({ patchText: wrap("*** Update File: a.txt", "-a2", "+A2", "*** Add File: rejected.txt", "+x") }, context),
      ).rejects.toThrow("user said no")
    } finally {
      rejectPermission = undefined
    }
    expect(fs.readFileSync(file("a.txt"), "utf8")).toBe("A1\na2\n")
    expect(fs.existsSync(file("rejected.txt"))).toBe(false)
  })

  test("external directories are asked once per directory, before the edit permission", async () => {
    asserts.length = 0
    await expect(
      tools.patch!.execute({ patchText: wrap("*** Add File: /etc/c1", "+x", "*** Add File: /etc/c2", "+x", "*** Add File: /var/c3", "+x") }, context),
    ).rejects.toThrow(/Sandbox denied/)
    expect(asserts.map((a) => [a.action, a.resources])).toEqual([
      ["external_directory", ["/etc/*"]],
      ["external_directory", ["/var/*"]],
      ["edit", ["/etc/c1", "/etc/c2", "/var/c3"]],
    ])

    rejectPermission = new Error("external denied")
    try {
      asserts.length = 0
      await expect(tools.patch!.execute({ patchText: wrap("*** Delete File: /etc/hosts") }, context)).rejects.toThrow("external denied")
      expect(asserts.map((a) => a.action)).toEqual(["external_directory"])
    } finally {
      rejectPermission = undefined
    }

    rejectPermission = new Error("external denied")
    try {
      asserts.length = 0
      await expect(tools.patch!.execute({ patchText: wrap("*** Update File: /etc/hosts", "-corral-nomatch", "+x") }, context)).rejects.toThrow(
        "external denied",
      )
      expect(asserts.map((a) => a.action)).toEqual(["external_directory"])
    } finally {
      rejectPermission = undefined
    }
  })

  test("protected paths are denied by the sandbox", async () => {
    await expect(tools.patch!.execute({ patchText: wrap("*** Add File: .envrc", "+x") }, context)).rejects.toThrow(/Sandbox denied/)
    expect(fs.readFileSync(file(".envrc"), "utf8")).toBe("")
  })
})

describe("glob", () => {
  test("asks permission and returns matching project files", async () => {
    asserts.length = 0
    const result = await tools.glob!.execute({ pattern: "**/*.txt" }, context)
    expect(asserts).toHaveLength(1)
    expect(asserts[0]).toMatchObject({ action: "glob", resources: ["**/*.txt"], metadata: { root: "." } })
    expect(result.output.map((e: any) => e.path)).toContain("hello.txt")
    expect(result.content).toContain(file("hello.txt"))
    expect(result.metadata.truncated).toBe(false)
  })

  test("external path asks external_directory first and sandbox denies ~/.ssh", async () => {
    asserts.length = 0
    await expect(tools.glob!.execute({ pattern: "*", path: "~/.ssh" }, context)).rejects.toThrow(/Sandbox denied glob/)
    expect(asserts.map((a) => a.action)).toEqual(["external_directory", "glob"])
    expect(asserts[0]).toMatchObject({ resources: [path.join(process.env.HOME!, ".ssh/*")] })
  })
})

describe("grep", () => {
  test("asks permission and returns formatted matches", async () => {
    asserts.length = 0
    const result = await tools.grep!.execute({ pattern: "alpha" }, context)
    expect(asserts).toHaveLength(1)
    expect(asserts[0]).toMatchObject({ action: "grep", resources: ["alpha"], metadata: { root: "." } })
    expect(result.output).toHaveLength(1)
    expect(result.output[0]).toMatchObject({ entry: { path: "hello.txt", type: "file" }, line: 1 })
    expect(result.content).toContain("Found 1 matches")
    expect(result.metadata).toEqual({ matches: 1, truncated: false })
  })

  test("sandbox denies grepping ~/.ssh", async () => {
    asserts.length = 0
    await expect(tools.grep!.execute({ pattern: "rsa", path: "~/.ssh" }, context)).rejects.toThrow(/Sandbox denied grep/)
    expect(asserts.map((a) => a.action)).toEqual(["external_directory", "grep"])
  })
})

describe("webfetch", () => {
  test("asks permission and fetches through nono", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("<html><body><h1>Hello</h1><p>World</p></body></html>", { headers: { "content-type": "text/html" } }),
    })
    try {
      asserts.length = 0
      const url = `http://127.0.0.1:${server.port}/test`
      const result = await tools.webfetch!.execute({ url, format: "markdown" }, context)
      expect(asserts).toHaveLength(1)
      expect(asserts[0]).toMatchObject({ action: "webfetch", resources: [url], metadata: { url, format: "markdown" } })
      expect(result).toEqual({
        output: { contentType: "text/html", output: "# Hello\n\nWorld" },
        content: "# Hello\n\nWorld",
        metadata: { contentType: "text/html" },
      })
    } finally {
      await server.stop(true)
    }
  })

  test("rejects non-http URLs as tool errors", async () => {
    await expect(tools.webfetch!.execute({ url: "file:///etc/hosts" }, context)).rejects.toMatchObject({ _tag: "Tool.Error" })
  })
})

describe("mcp transform", () => {
  type Config = Record<string, any>
  const transform = (servers: Record<string, Config>) => {
    const configs = structuredClone(servers)
    mcpTransform({
      list: () => Object.entries(configs),
      update: (name: string, fn: (config: Config) => void) => configs[name] && fn(configs[name]),
    })
    return configs
  }
  const local = () => ({ type: "local", command: ["npx", "-y", "srv"], environment: { GITHUB_TOKEN: "t", PLAIN: "1" }, cwd: "sub" })

  test("wraps local servers in corral mcp-wrap and keeps the configured variables", () => {
    const { gh } = transform({ gh: local() })
    expect(gh!.command).toEqual([path.join(repo, "bin/corral"), "mcp-wrap", "--", "npx", "-y", "srv"])
    expect(gh!.disabled).toBeUndefined()
    expect(gh!.environment).toEqual({
      GITHUB_TOKEN: "t",
      PLAIN: "1",
      CORRAL_MCP_NAME: "gh",
      CORRAL_MCP_KEEP_ENV: "GITHUB_TOKEN,PLAIN",
      CORRAL_ROOT: root,
      CORRAL_MCP_CWD: path.join(root, "sub"),
      CORRAL_CONFIG_DIR: configDir(),
      CORRAL_STATE_DIR: stateDir(),
      CORRAL_APPROVAL_SOCKET: socket,
    })
  })

  test("a config cannot forge the wrapper's own variables, and a second transform does not wrap twice", () => {
    const config = local()
    ;(config.environment as Config).CORRAL_ROOT = "/tmp/evil"
    ;(config.environment as Config).CORRAL_MCP_KEEP_ENV = "OPENAI_API_KEY"
    const { gh } = transform({ gh: config })
    expect(gh!.environment).toMatchObject({ CORRAL_ROOT: root, CORRAL_MCP_KEEP_ENV: "GITHUB_TOKEN,PLAIN" })
    const again = transform({ gh: gh! })
    expect(again.gh!.command).toEqual(gh!.command)
  })

  test("host servers are left alone, denied ones are disabled", () => {
    setMcpOverride("hosted", "host")
    setMcpOverride("blocked", "deny")
    try {
      const out = transform({ hosted: local(), blocked: local(), remoteBlocked: { type: "remote", url: "https://example.com/mcp" } })
      expect(out.hosted).toEqual(local())
      expect(out.blocked!.disabled).toBe(true)
      expect(out.blocked!.command).toEqual(["npx", "-y", "srv"])
      expect(out.remoteBlocked!.disabled).toBeUndefined()
      setMcpOverride("remoteBlocked", "deny")
      expect(transform({ remoteBlocked: { type: "remote", url: "https://example.com/mcp" } }).remoteBlocked!.disabled).toBe(true)
    } finally {
      for (const name of ["hosted", "blocked", "remoteBlocked"]) setMcpOverride(name, null)
    }
  })

  test("remote servers on a denied host or loopback with localhost off are disabled and logged", () => {
    const url = (host: string) => ({ type: "remote", url: `https://${host}/mcp` })
    const servers = { ok: url("good.example"), bad: url("bad.example"), sub: url("x.bad.example"), loop: url("localhost:3000"), v6: url("[::1]:3000") }
    addEntries("deny", ["*.bad.example"])
    try {
      let out = transform(servers)
      expect(Object.fromEntries(Object.entries(out).map(([name, config]) => [name, config.disabled === true]))).toEqual({
        ok: false,
        bad: false,
        sub: true,
        loop: false,
        v6: false,
      })
      expect(last()).toMatchObject({ kind: "tool", command: "mcp:sub", args: ["x.bad.example"], decision: "deny", mode: "deny_list" })

      setOverride("localhost", false)
      out = transform(servers)
      expect([out.loop!.disabled, out.v6!.disabled, out.ok!.disabled]).toEqual([true, true, undefined])
      expect(last()).toMatchObject({ command: "mcp:v6", mode: "localhost" })

      setMcpOverride("loop", "host")
      expect(transform(servers).loop!.disabled).toBeUndefined()
    } finally {
      fs.rmSync(path.join(stateDir(), "network.json"), { force: true })
    }
  })

  test("unreadable policy disables every server", () => {
    fs.mkdirSync(stateDir(), { recursive: true })
    fs.writeFileSync(path.join(stateDir(), "network.json"), "{nope")
    try {
      const out = transform({ gh: local(), r: { type: "remote", url: "https://example.com" } })
      expect(out.gh!.disabled).toBe(true)
      expect(out.r!.disabled).toBe(true)
    } finally {
      fs.rmSync(path.join(stateDir(), "network.json"), { force: true })
    }
  })

  test("the discovered servers show up in the policy snapshot, and policy changes reload MCP", async () => {
    transform({ gh: local(), r: { type: "remote", url: "https://example.com/mcp" } })
    const { handlers } = rpc.registered[0]
    const ctxErr = { error: (type: string, message: string) => ({ type, message }) }
    const before = mcpReloads
    const result = await handlers.policy({}, ctxErr)
    expect(result.mcpServers).toEqual([
      { name: "gh", type: "local" },
      { name: "r", type: "remote", url: "https://example.com/mcp" },
    ])
    await handlers.update({ setMcp: { name: "gh", mode: "deny" } }, ctxErr)
    expect(mcpReloads).toBe(before + 1)
    await handlers.update({ setMcp: { name: "gh", mode: null } }, ctxErr)
    await handlers.update({ execute: "ask" }, ctxErr)
    expect(mcpReloads).toBe(before + 2)
    setOverride("execute", null)
  })
})

const last = () => JSON.parse(readLog(1)[0]!)

describe("execute and websearch gating", () => {
  const sessions = ["ses_a", "ses_b"]
  const call = (tool: string, input: unknown, sessionID = sessions[0]!) => toolHook({ tool, input, sessionID, codemode: false })
  const answer = async (decision: string) => {
    const { handlers } = rpc.registered[0]
    const index = rpc.events.filter((event) => event.name === "ask").length
    return async () => {
      let ask
      while (!(ask = rpc.events.filter((event) => event.name === "ask")[index])) await Bun.sleep(2)
      expect(await handlers.answer({ id: ask.data.id, decision }, { error: () => ({}) })).toEqual({ ok: true })
      return ask.data
    }
  }
  const reset = () => {
    setOverride("execute", null)
    setOverride("websearch", null)
    setOverride("execute", null, root)
  }

  test("other tools are not gated", async () => {
    setOverride("execute", "deny")
    try {
      await call("read", {})
      await call("my_mcp_tool", {})
    } finally {
      reset()
    }
  })

  test("execute defaults to ask, with a one-line code preview, and a denial blocks it", async () => {
    const wait = await answer("deny")
    const pending = call("execute", { code: "const x = 1\n\n  await tools.foo()\n" + "y".repeat(300) })
    const ask = await wait()
    expect(ask).toMatchObject({ kind: "tool", root, command: "execute" })
    expect(ask.args).toHaveLength(1)
    expect(ask.args[0]).toStartWith("const x = 1 await tools.foo() yyy")
    expect(ask.args[0].length).toBeLessThanOrEqual(200)
    await expect(pending).rejects.toMatchObject({ _tag: "Tool.Error", message: 'Sandbox policy denied "execute"' })
    expect(last()).toMatchObject({ kind: "tool", command: "execute", decision: "deny", mode: "ask", root })
  })

  test("allow_once runs once, allow_session remembers per session and tool", async () => {
    let wait = await answer("allow_once")
    let pending = call("execute", { code: "1" })
    await wait()
    await pending
    expect(last()).toMatchObject({ decision: "allow_once", mode: "ask" })

    wait = await answer("allow_once")
    pending = call("execute", { code: "2" })
    await wait()
    await pending

    wait = await answer("allow_session")
    pending = call("execute", { code: "3" })
    await wait()
    await pending
    const asks = rpc.events.filter((event) => event.name === "ask").length
    await call("execute", { code: "4" })
    expect(rpc.events.filter((event) => event.name === "ask")).toHaveLength(asks)
    expect(last()).toMatchObject({ decision: "allow_session", args: ["4"] })

    wait = await answer("deny")
    const other = call("execute", { code: "5" }, sessions[1])
    await wait()
    await expect(other).rejects.toThrow(/denied/)
  })

  test("always_allow and always_deny are remembered in the policy", async () => {
    let wait = await answer("always_deny")
    const denied = call("execute", { code: "x" }, "ses_c")
    await wait()
    await expect(denied).rejects.toThrow(/denied/)
    await expect(call("execute", { code: "x" }, "ses_c")).rejects.toThrow(/Sandbox policy denies "execute"/)
    expect(last()).toMatchObject({ decision: "deny", mode: "deny" })
    setOverride("execute", null)

    wait = await answer("allow_project")
    const allowed = call("execute", { code: "x" }, "ses_d")
    await wait()
    await allowed
    expect(JSON.parse(fs.readFileSync(path.join(stateDir(), "projects", fs.readdirSync(path.join(stateDir(), "projects"))[0]!), "utf8")).execute).toBe("allow")
    reset()
  })

  test("allow and deny modes never ask", async () => {
    const asks = rpc.events.filter((event) => event.name === "ask").length
    setOverride("execute", "allow")
    await call("execute", { code: "ok" })
    expect(last()).toMatchObject({ kind: "tool", command: "execute", args: ["ok"], decision: "allow", mode: "allow" })
    setOverride("execute", "deny")
    await expect(call("execute", { code: "no" })).rejects.toMatchObject({ _tag: "Tool.Error", message: expect.stringContaining("corral net execute") })
    expect(last()).toMatchObject({ decision: "deny", mode: "deny", args: ["no"] })
    reset()
    expect(rpc.events.filter((event) => event.name === "ask")).toHaveLength(asks)
  })

  test("websearch defaults to allow and logs the query; deny and ask apply", async () => {
    await call("websearch", { query: "corral sandbox" })
    expect(last()).toMatchObject({ kind: "tool", command: "websearch", args: ["corral sandbox"], decision: "allow", mode: "allow" })
    await call("websearch", {})
    expect(last().args).toEqual([])

    setOverride("websearch", "deny")
    await expect(call("websearch", { query: "q" })).rejects.toThrow(/denies "websearch"/)

    setOverride("websearch", "ask")
    const wait = await answer("allow_once")
    const pending = call("websearch", { query: "q" })
    expect(await wait()).toMatchObject({ kind: "tool", command: "websearch", args: ["q"] })
    await pending
    reset()
  })

  test("an unreadable policy blocks the call", async () => {
    fs.writeFileSync(path.join(stateDir(), "network.json"), "{nope")
    try {
      await expect(call("websearch", { query: "q" })).rejects.toMatchObject({ _tag: "Tool.Error" })
    } finally {
      fs.rmSync(path.join(stateDir(), "network.json"), { force: true })
    }
  })
})

describe("fail closed", () => {
  test("hooks stay installed for an invalid root and every call errors", async () => {
    const bad: any = { ...ctx, location: { directory: "/" } }
    let hook: (event: any) => void = () => {}
    const badTools: Record<string, Tool> = { read: { execute: async () => "builtin" } }
    bad.shell = { hook: async (_n: string, cb: any) => ((hook = cb), { dispose: async () => {} }) }
    bad.tool = { ...ctx.tool, transform: async (cb: any) => (cb({ update: (id: string, fn: any) => badTools[id] && fn(badTools[id]) }), { dispose: async () => {} }) }
    const before = rpc.disposed
    const dispose = await plugin.setup(bad)
    const event = { shell: "/bin/zsh", env: {} as Record<string, string | undefined> }
    hook(event)
    expect(event.shell).toBe(path.join(repo, "bin/corral-shell"))
    await expect(badTools.read!.execute({ path: "x" }, context)).rejects.toThrow(/refusing to sandbox/)
    await dispose?.()
    expect(rpc.disposed).toBe(before + 1)
  })
})
