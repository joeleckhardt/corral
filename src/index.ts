import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { parsePatch, PatchError } from "./patch.ts"
import { createAsks, createHandlers } from "./desktop.ts"
import { appendLog, loadPolicy, mcpMode, refusedBy, startApprovalServer, type ApprovalServer } from "./network.ts"
import rpcDefinition from "./rpc.ts"
import { HelperClient, HelperError } from "./helper-client.ts"
import type { McpServerInfo } from "./rpc.ts"
import type { EditResult, GlobResult, GrepResult, PlanResult, ReadResult } from "./types.ts"
import { cleanTempDirs, CorralError, displayPath, isSecretEnvName, packageRoot, type SandboxOptions } from "./sandbox.ts"
import { runSandboxedWebfetch } from "./webfetch.ts"
import { configDir, stateDir } from "./xdg.ts"

const corralShell = path.join(packageRoot, "bin/corral-shell")
const corralBin = path.join(packageRoot, "bin/corral")

const PREVIEW_CHARS = 200

/** One line of at most PREVIEW_CHARS, for the approval dialog and the log. */
const preview = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > PREVIEW_CHARS ? line.slice(0, PREVIEW_CHARS - 1) + "…" : line
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined
}

export default Plugin.define({
  id: "corral",
  async setup(ctx) {
    // Hooks are registered unconditionally and validate the root on use, so a bad root can never leave
    // the built-in (unsandboxed) shell or file tools in place.
    const root = ctx.location.directory
    const options: SandboxOptions = {
      allowedRoots: stringList(ctx.options.allowedRoots),
      nonoBin: typeof ctx.options.nonoBin === "string" ? ctx.options.nonoBin : undefined,
    }
    try {
      cleanTempDirs()
    } catch {}
    const helper = new HelperClient(root, options)
    let registration: Awaited<ReturnType<typeof ctx.rpc.register<typeof rpcDefinition>>> | undefined
    const asks = createAsks(async (name, data) => void (await registration?.events.emit(name, data)))
    // Without the server, unknown hosts follow the policy but cannot be logged or asked about.
    let approval: ApprovalServer | undefined
    try {
      approval = await startApprovalServer({ root, ask: asks.ask })
    } catch (error) {
      console.error(`corral: network approval server not started: ${(error as Error).message}`)
    }
    const stop = async () => {
      try {
        await registration?.dispose()
      } finally {
        await approval?.close()
      }
    }
    // A failed registration must not leave the approval socket behind.
    const fail = async (error: unknown): Promise<never> => {
      asks.close()
      await stop()
      throw error
    }
    // Servers seen in OpenCode's config by the last MCP transform, for the Desktop settings page.
    let mcpServers: McpServerInfo[] = []
    const reloadMcp = () => {
      ctx.mcp?.reload?.().catch((error: unknown) => console.error(`corral: could not reload MCP servers: ${(error as Error).message}`))
    }
    registration = await ctx.rpc.register(rpcDefinition, createHandlers(asks, root, { servers: () => mcpServers, changed: reloadMcp })).catch(fail)
    // The wrapper takes policy paths and the socket from here, never from the session-influenced environment.
    const dirs = { CORRAL_CONFIG_DIR: configDir(), CORRAL_STATE_DIR: stateDir() }

    const call = async <T,>(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<T> => {
      try {
        return await helper.call<T>(method, { ...params, root }, { signal })
      } catch (error) {
        if (error instanceof HelperError || error instanceof CorralError) throw new ToolError({ message: error.message })
        throw error
      }
    }
    const resolve = (input: string) =>
      path.resolve(root, input === "~" ? os.homedir() : input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input)
    const display = (input: string) => displayPath(root, resolve(input))

    type ToolContext = { sessionID: any; agent: any; messageID: any; id: any }
    const source = (context: ToolContext) => ({ type: "tool" as const, messageID: context.messageID, id: context.id })

    // Same check as OpenCode's built-in tools make for targets outside the project, before touching anything.
    const assertExternalIfNeeded = async (input: string, context: ToolContext, asked = new Set<string>(), asDir = false) => {
      const resolved = resolve(input)
      const rel = path.relative(root, resolved)
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return
      const pattern = path.join(asDir ? resolved : path.dirname(resolved), "*")
      if (asked.has(pattern)) return
      asked.add(pattern)
      await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: source(context),
        action: "external_directory",
        resources: [pattern],
        save: [pattern],
      })
    }

    const shellHook = await ctx.shell.hook("create.before", (event) => {
      for (const name of Object.keys(event.env)) if (isSecretEnvName(name)) delete event.env[name]
      event.env.CORRAL_REAL_SHELL = event.shell
      event.env.CORRAL_ROOT = root
      if (options.allowedRoots) event.env.CORRAL_ALLOWED_ROOTS = options.allowedRoots.join(path.delimiter)
      if (options.nonoBin) event.env.CORRAL_NONO_BIN = options.nonoBin
      Object.assign(event.env, dirs)
      if (approval) event.env.CORRAL_APPROVAL_SOCKET = approval.socket
      else delete event.env.CORRAL_APPROVAL_SOCKET
      event.shell = corralShell
    }).catch(fail)

    // Local MCP servers start through `corral mcp-wrap`, which re-reads the policy on every start. The wrapper's
    // environment names the server and which of its configured variables may keep a secret-looking name.
    const mcpTransform = await ctx.mcp?.transform((editor) => {
      const seen: McpServerInfo[] = []
      for (const [name, config] of editor.list()) {
        const info: McpServerInfo = config.type === "remote" ? { name, type: "remote", url: config.url } : { name, type: "local" }
        seen.push(info)
        let policy
        try {
          policy = loadPolicy(root)
        } catch (error) {
          console.error(`corral: MCP server "${name}" disabled: ${(error as Error).message}`)
          editor.update(name, (server) => void (server.disabled = true))
          continue
        }
        const mode = mcpMode(policy, name)
        if (mode === "deny") {
          editor.update(name, (server) => void (server.disabled = true))
          continue
        }
        if (config.type === "remote") {
          if (mode === "host") continue
          let host = ""
          try {
            host = new URL(config.url).hostname
          } catch {}
          const refused = host ? refusedBy(policy, host) : "invalid"
          if (!refused) continue
          console.error(`corral: remote MCP server "${name}" disabled: ${host || config.url} is refused by the network policy (${refused})`)
          try {
            appendLog({ kind: "tool", root, command: `mcp:${name}`, args: [host || config.url], decision: "deny", mode: refused })
          } catch {}
          editor.update(name, (server) => void (server.disabled = true))
          continue
        }
        if (mode === "host") continue
        editor.update(name, (server) => {
          if (server.type !== "local" || server.command[0] === corralBin) return
          const env = Object.fromEntries(
            Object.entries(server.environment ?? {}).filter(([key]) => !key.startsWith("CORRAL_") && !key.startsWith("NONO_")),
          )
          env.CORRAL_MCP_NAME = name
          env.CORRAL_MCP_KEEP_ENV = Object.keys(env).filter((key) => !key.startsWith("CORRAL_")).join(",")
          env.CORRAL_ROOT = root
          env.CORRAL_MCP_CWD = path.resolve(root, server.cwd ?? ".")
          Object.assign(env, dirs)
          if (options.allowedRoots) env.CORRAL_ALLOWED_ROOTS = options.allowedRoots.join(path.delimiter)
          if (options.nonoBin) env.CORRAL_NONO_BIN = options.nonoBin
          if (approval) env.CORRAL_APPROVAL_SOCKET = approval.socket
          server.environment = env
          server.command = [corralBin, "mcp-wrap", "--", ...server.command]
        })
      }
      mcpServers = seen
    })?.catch(fail)

    // Allowed for the rest of an OpenCode session by "Allow for this command".
    const sessionAllowedTools = new Set<string>()
    const toolHook = await ctx.tool.hook("execute.before", async (event) => {
      if (event.tool !== "execute" && event.tool !== "websearch") return
      const tool = event.tool
      const input = (typeof event.input === "object" && event.input !== null ? event.input : {}) as Record<string, unknown>
      const text = tool === "execute" ? input.code : input.query
      const summary = typeof text === "string" ? preview(text) : ""
      const args = summary ? [summary] : []
      const key = `${event.sessionID}:${tool}`
      const log = (decision: string, mode: string) => {
        try {
          appendLog({ kind: "tool", root, command: tool, args, decision, mode })
        } catch {}
      }
      let mode
      try {
        mode = loadPolicy(root)[tool]
      } catch (error) {
        throw new ToolError({ message: `Sandbox policy for "${tool}" is unreadable: ${(error as Error).message}` })
      }
      if (mode === "deny") {
        log("deny", "deny")
        throw new ToolError({ message: `Sandbox policy denies "${tool}" (change via \`corral policy ${tool} allow|ask\` or Settings → Corral)` })
      }
      if (mode === "allow") return log("allow", "allow")
      if (sessionAllowedTools.has(key)) return log("allow_session", "ask")
      const answer = await asks.ask({ kind: "tool", root, command: tool, args })
      const allowed = answer === "allow_once" || answer === "allow_session"
      if (answer === "allow_session") sessionAllowedTools.add(key)
      log(allowed ? answer : "deny", "ask")
      if (!allowed) throw new ToolError({ message: `Sandbox policy denied "${tool}"` })
    }).catch(fail)

    const editFiles = (plan: PlanResult) =>
      plan.files.map((file) => ({
        file: file.relativePath,
        patch: file.patch,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
      }))

    const transform = await ctx.tool.transform((editor) => {
      editor.update("read", (tool) => {
        tool.execute = async (input: any, context) => {
          await assertExternalIfNeeded(String(input.path), context)
          const target = display(String(input.path))
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: source(context),
            action: "read",
            resources: [target],
            save: [target],
          })
          const res = await call<ReadResult>("read", { path: input.path, offset: input.offset, limit: input.limit }, context.signal)
          if (res.type === "directory") {
            const first = res.offset
            return {
              output: { type: "directory", ...(res.next !== undefined ? { next: res.next } : {}), entries: res.entries },
              content:
                `Read directory ${res.resolvedPath}, entries ${first}-${first + res.entries.length - 1}` +
                (res.entries.length ? "\n" + res.entries.join("\n") : ""),
              metadata: { truncated: res.truncated },
            }
          }
          if (res.type === "media") {
            return {
              output: { type: "media", mime: res.mime, name: res.name, uri: res.dataUri },
              content: [{ type: "file", uri: res.dataUri, mime: res.mime, name: res.name }],
              metadata: { truncated: false },
            }
          }
          return {
            output: { type: "text", offset: res.startLine, ...(res.next !== undefined ? { next: res.next } : {}), content: res.content },
            content:
              `Read file ${res.resolvedPath}, lines ${res.startLine}-${res.endLine}` +
              (res.lines.length ? "\n" + res.lines.map((line, i) => `${res.startLine + i}: ${line}`).join("\n") : "") +
              (res.truncated ? `\n(showing lines ${res.startLine}-${res.endLine} of ${res.totalLines}; use offset=${res.next} to read more)` : ""),
            metadata: { truncated: res.truncated },
          }
        }
      })

      editor.update("edit", (tool) => {
        tool.execute = async (input: any, context) => {
          const params = { path: input.path, oldString: input.oldString, newString: input.newString, replaceAll: input.replaceAll }
          await assertExternalIfNeeded(String(input.path), context)
          const plan = await call<EditResult>("edit", { ...params, dryRun: true }, context.signal)
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: source(context),
            action: "edit",
            resources: [plan.relativePath],
            save: [plan.relativePath],
            metadata: {
              files: [
                { file: plan.relativePath, patch: plan.patch, status: "modified", additions: plan.additions, deletions: plan.deletions },
              ],
            },
          })
          const applied = await call<EditResult>("edit", { ...params, dryRun: false, expectedHash: plan.hash }, context.signal)
          return {
            output: `Edited ${applied.relativePath} (${applied.replacements} replacement${applied.replacements === 1 ? "" : "s"})`,
            metadata: {
              files: [
                {
                  file: applied.relativePath,
                  patch: applied.patch,
                  status: "modified",
                  additions: applied.additions,
                  deletions: applied.deletions,
                },
              ],
            },
          }
        }
      })

      editor.update("write", (tool) => {
        tool.execute = async (input: any, context) => {
          const params = { path: input.path, content: input.content }
          await assertExternalIfNeeded(String(input.path), context)
          const plan = await call<PlanResult>("write", { ...params, dryRun: true }, context.signal)
          const [file] = plan.files
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: source(context),
            action: "edit",
            resources: [file!.relativePath],
            save: [file!.relativePath],
            metadata: { files: editFiles(plan) },
          })
          await call<PlanResult>("write", { ...params, dryRun: false, expectedHashes: plan.hashes }, context.signal)
          return { output: `${file!.status === "added" ? "Created" : "Wrote"} file successfully: ${file!.relativePath}` }
        }
      })

      editor.update("patch", (tool) => {
        tool.execute = async (input: any, context) => {
          const params = { patchText: input.patchText }
          let hunks
          try {
            hunks = parsePatch(String(input.patchText))
          } catch (error) {
            if (error instanceof PatchError) throw new ToolError({ message: `patch verification failed: ${error.message}` })
            throw error
          }
          // Before the helper reads anything, so a patch cannot probe files outside the project unasked.
          const asked = new Set<string>()
          for (const hunk of hunks) {
            for (const target of [hunk.path, hunk.type === "update" ? hunk.moveTo : undefined]) {
              if (target !== undefined) await assertExternalIfNeeded(target, context, asked)
            }
          }
          const plan = await call<PlanResult>("patch", { ...params, dryRun: true }, context.signal)
          const files = editFiles(plan)
          const resources = plan.paths.map(display)
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: source(context),
            action: "edit",
            resources,
            save: resources,
            metadata: { filepath: resources.join(", "), diff: files.map((file) => file.patch).join("\n"), files },
          })
          await call<PlanResult>("patch", { ...params, dryRun: false, expectedHashes: plan.hashes }, context.signal)
          const flag = { added: "A", modified: "M", deleted: "D" }
          return {
            output: {},
            content: `Success. Updated the following files:\n${plan.files.map((file) => `${flag[file.status]} ${file.relativePath}`).join("\n")}`,
            metadata: { files },
          }
        }
      })

      editor.update("glob", (tool) => {
        tool.execute = async (input: any, context) => {
          const pattern = String(input.pattern)
          if (input.path !== undefined) await assertExternalIfNeeded(String(input.path), context, new Set(), true)
          const resolvedRoot = input.path !== undefined ? display(String(input.path)) : "."
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: source(context),
            action: "glob",
            resources: [pattern],
            save: ["*"],
            metadata: {
              root: resolvedRoot,
              ...(input.path !== undefined ? { path: String(input.path) } : {}),
            },
          })
          const res = await call<GlobResult>(
            "glob",
            { pattern, path: input.path, hidden: input.hidden, limit: input.limit },
            context.signal,
          )
          const output = res.entries.map((entry) => ({ path: entry.path, type: entry.type }))
          const content =
            res.entries.length === 0
              ? "No files found"
              : res.entries.map((entry) => entry.resolvedPath).join("\n") +
                (res.truncated
                  ? `\n\n(Results are truncated: showing first ${res.entries.length} results. Consider using a more specific path or pattern.)`
                  : "")
          return {
            output,
            content,
            metadata: { count: res.entries.length, truncated: res.truncated },
          }
        }
      })

      editor.update("grep", (tool) => {
        tool.execute = async (input: any, context) => {
          const pattern = String(input.pattern)
          if (input.path !== undefined) await assertExternalIfNeeded(String(input.path), context)
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: source(context),
            action: "grep",
            resources: [pattern],
            save: ["*"],
            metadata: {
              root: ".",
              ...(input.path !== undefined ? { path: String(input.path) } : {}),
            },
          })
          const res = await call<GrepResult>(
            "grep",
            {
              pattern,
              path: input.path,
              include: input.include,
              caseSensitive: input.caseSensitive,
              literal: input.literal,
              limit: input.limit,
            },
            context.signal,
          )
          const output = res.matches.map((match) => ({
            entry: { path: match.path, type: "file" as const },
            line: match.line,
            offset: match.offset,
            text: match.text,
            submatches: match.submatches,
          }))
          let content: string
          if (res.matches.length === 0) {
            content = "No matches found"
          } else {
            const lines: string[] = [`Found ${res.matches.length} matches`]
            let currentFile = ""
            for (const match of res.matches) {
              if (match.resolvedPath !== currentFile) {
                currentFile = match.resolvedPath
                lines.push(`${currentFile}:`)
              }
              lines.push(`  Line ${match.line}: ${match.text}`)
            }
            if (res.truncated) {
              lines.push("", `(Results are truncated: showing first ${res.matches.length} results. Consider using a more specific path or pattern.)`)
            }
            content = lines.join("\n")
          }
          return {
            output,
            content,
            metadata: { matches: res.matches.length, truncated: res.truncated },
          }
        }
      })

      editor.update("webfetch", (tool) => {
        tool.execute = async (input: any, context) => {
          const url = String(input.url)
          const format = input.format === "text" || input.format === "html" || input.format === "markdown" ? input.format : "markdown"
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: source(context),
            action: "webfetch",
            resources: [url],
            save: ["*"],
            metadata: { url, format },
          })
          try {
            const res = await runSandboxedWebfetch({
              root,
              request: { url, format, timeout: input.timeout },
              approvalSocket: approval?.socket,
              options,
              signal: context.signal,
            })
            return {
              output: { contentType: res.contentType, output: res.output },
              content: res.output,
              metadata: { contentType: res.contentType },
            }
          } catch (error) {
            if (error instanceof CorralError) throw new ToolError({ message: error.message })
            throw error
          }
        }
      })
    }).catch(fail)

    const tools = new Set((await ctx.tool.list().catch(fail)).map((tool) => tool.id))
    for (const name of ["read", "edit", "write", "patch", "glob", "grep", "webfetch"]) {
      if (!tools.has(name)) console.error(`corral: built-in tool "${name}" not found; it cannot be sandboxed`)
    }

    return async () => {
      asks.close()
      try {
        await shellHook.dispose()
        await transform.dispose()
        await mcpTransform?.dispose()
        await toolHook.dispose()
        await helper.dispose()
      } finally {
        await stop()
      }
    }
  },
})
