import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildNonoCredentials, BUILTIN_CREDENTIAL_PRESETS, isValidUpstream, parseEndpointRule } from "../src/credentials.ts"
import { createAsks, createHandlers } from "../src/desktop.ts"
import {
  addCredentialEndpoint,
  loadPolicy,
  nonoNetwork,
  setCredentialMode,
  setCredentialOverride,
  startApprovalServer,
} from "../src/network.ts"
import { buildNonoCommand } from "../src/sandbox.ts"
import { projectsTemp, tempProject } from "./util.ts"

const scratch = projectsTemp(".corral-cred-test-")
const saved = {
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  CORRAL_CONFIG_DIR: process.env.CORRAL_CONFIG_DIR,
  CORRAL_STATE_DIR: process.env.CORRAL_STATE_DIR,
}

process.env.CORRAL_CONFIG_DIR = path.join(scratch, "config")
process.env.CORRAL_STATE_DIR = path.join(scratch, "state")

const cleanupDirs: string[] = []
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const d of cleanupDirs) fs.rmSync(d, { recursive: true, force: true })
  fs.rmSync(scratch, { recursive: true, force: true })
})

beforeEach(() => {
  fs.rmSync(path.join(scratch, "config"), { recursive: true, force: true })
  fs.rmSync(path.join(scratch, "state"), { recursive: true, force: true })
})

describe("credential policy & nono profile generation", () => {
  test("built-in presets include GitHub and GitLab only", () => {
    expect(BUILTIN_CREDENTIAL_PRESETS.map((p) => p.name)).toEqual(["github", "gitlab"])
  })

  test("validates upstream URLs and endpoint rules", () => {
    expect(isValidUpstream("https://api.github.com")).toBe(true)
    expect(isValidUpstream("http://127.0.0.1:8080")).toBe(true)
    expect(isValidUpstream("http://example.com")).toBe(false)
    expect(isValidUpstream("https://user:pass@api.github.com")).toBe(false)
    expect(parseEndpointRule("POST:/repos/*/issues")).toEqual({ method: "POST", path: "/repos/*/issues" })
    expect(parseEndpointRule("GET:relative")).toBeNull()
    expect(parseEndpointRule("BOGUS:/a")).toBeNull()
  })

  test("policy merges global and per-project credentials and builds nono custom_credentials", () => {
    const root = tempProject()
    cleanupDirs.push(root)

    setCredentialOverride("github", { mode: "read", source: { type: "keychain" } })
    setCredentialMode("github", "ask-write", root)
    addCredentialEndpoint("github", "POST:/repos/myorg/*/issues", root)

    const merged = loadPolicy(root)
    expect(merged.credentials.github).toMatchObject({
      mode: "ask-write",
      source: { type: "keychain" },
      allowEndpoints: ["POST:/repos/myorg/*/issues"],
    })

    const built = buildNonoCredentials(merged.credentials, "/tmp/fake.sock")
    expect(built.credentialNames).toEqual(["github"])
    expect(built.needsApprovalBackend).toBe(true)
    expect(built.customCredentials.github).toMatchObject({
      upstream: "https://api.github.com",
      credential_key: "keyring://corral/github",
      env_var: "GITHUB_TOKEN",
      inject_header: "Authorization",
      credential_format: "Bearer {}",
      phantom_format: "ghp_{}",
      endpoint_policy: {
        default: { decision: "approve" },
        allow: [
          { method: "GET", path: "/**" },
          { method: "HEAD", path: "/**" },
          { method: "OPTIONS", path: "/**" },
          { method: "POST", path: "/repos/myorg/*/issues" },
        ],
      },
    })
  })

  test("nono proxy injects the real secret upstream while exposing only a phantom token, and gates writes via approval", async () => {
    const root = tempProject()
    cleanupDirs.push(root)
    const received: Array<{ method: string; path: string; auth: string | null }> = []
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        received.push({ method: req.method, path: new URL(req.url).pathname, auth: req.headers.get("authorization") })
        return Response.json({ ok: true, method: req.method })
      },
    })

    const askEvents: any[] = []
    const asks = createAsks(async (name, data) => {
      if (name === "ask") {
        askEvents.push(data)
        // Approve POST /allowed, deny POST /blocked
        setTimeout(() => {
          asks.answer(data.id as string, data.path === "/allowed" ? "allow_once" : "deny")
        }, 10)
      }
    })
    const approval = await startApprovalServer({ root, ask: asks.ask })

    try {
      setCredentialOverride(
        "demo",
        {
          mode: "ask-write",
          source: { type: "env", name: "CORRAL_TEST_REAL_SECRET" },
          upstream: `http://127.0.0.1:${upstream.port}`,
          envVar: "DEMO_TOKEN",
          header: "Authorization",
          format: "Bearer {}",
        },
        root,
      )
      const policy = loadPolicy(root)
      const nono = buildNonoCommand({
        root,
        command: "/bin/sh",
        args: [
          "-c",
          [
            `printf 'TOKEN=%s\n' "$DEMO_TOKEN"`,
            `curl -sS -w '\nGET:%{http_code}\n' -H "Authorization: Bearer $DEMO_TOKEN" "$DEMO_BASE_URL/read"`,
            `curl -sS -w '\nPOST_OK:%{http_code}\n' -H "Authorization: Bearer $DEMO_TOKEN" -X POST "$DEMO_BASE_URL/allowed"`,
            `curl -sS -w '\nPOST_NO:%{http_code}\n' -H "Authorization: Bearer $DEMO_TOKEN" -X POST "$DEMO_BASE_URL/blocked"`,
          ].join("; "),
        ],
        network: nonoNetwork(policy, approval.socket),
      })

      const proc = Bun.spawn([nono.bin, ...nono.args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, TMPDIR: nono.tmpDir, CORRAL_TEST_REAL_SECRET: "real-api-secret-xyz" },
      })
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      expect(code, stderr).toBe(0)
      expect(stdout).not.toContain("real-api-secret-xyz")
      expect(stdout).toContain("GET:200")
      expect(stdout).toContain("POST_OK:200")
      expect(stdout).toContain("POST_NO:403")

      expect(received).toEqual([
        { method: "GET", path: "/read", auth: "Bearer real-api-secret-xyz" },
        { method: "POST", path: "/allowed", auth: "Bearer real-api-secret-xyz" },
      ])
      expect(askEvents.map((e) => [e.kind, e.route, e.method, e.path])).toEqual([
        ["endpoint", "demo", "POST", "/allowed"],
        ["endpoint", "demo", "POST", "/blocked"],
      ])
    } finally {
      asks.close()
      await approval.close()
      upstream.stop()
    }
  })

  test("RPC update sets and resets credentials without ever exposing secrets", async () => {
    const root = tempProject()
    cleanupDirs.push(root)
    const asks = createAsks(async () => {})
    const handlers = createHandlers(asks, root)
    const ctx = { error: (type: "invalid", message: string, data: Record<string, never>) => ({ _error: type, message, data }) }

    const res: any = await handlers.update(
      {
        scope: "project",
        root,
        setCredential: { name: "gitlab", policy: { mode: "read", source: { type: "keychain" } } },
      },
      ctx,
    )
    expect(res.merged.credentials.gitlab).toEqual({ mode: "read", source: { type: "keychain" } })
    expect(res.credentialPresets.map((p: any) => p.name)).toEqual(["github", "gitlab"])

    const cleared: any = await handlers.update({ scope: "project", root, setCredential: { name: "gitlab", policy: null } }, ctx)
    expect(cleared.merged.credentials.gitlab).toBeUndefined()
    asks.close()
  })
})
