import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { HelperClient, HelperError } from "./helper-client.ts"
import type { EditResult, ReadResult } from "./types.ts"
import { CorralError, displayPath, isSecretEnvName, packageRoot, type SandboxOptions } from "./sandbox.ts"

const corralShell = path.join(packageRoot, "bin/corral-shell")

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
    const helper = new HelperClient(root, options)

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
    const assertExternalIfNeeded = async (input: string, context: ToolContext) => {
      const resolved = resolve(input)
      const rel = path.relative(root, resolved)
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return
      const pattern = path.join(path.dirname(resolved), "*")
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
      event.shell = corralShell
    })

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
    })

    const tools = new Set((await ctx.tool.list()).map((tool) => tool.id))
    for (const name of ["read", "edit"]) {
      if (!tools.has(name)) console.error(`corral: built-in tool "${name}" not found; it cannot be sandboxed`)
    }

    return async () => {
      await shellHook.dispose()
      await transform.dispose()
      await helper.dispose()
    }
  },
})
