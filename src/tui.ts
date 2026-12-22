import path from "node:path"
import * as Plugin from "@opencode/plugin/tui/plugin"
import rpcDefinition, { type AskEvent, type Decision } from "./rpc.ts"

type TuiContext = Plugin.Context

interface PendingAsk {
  ask: AskEvent
  location: { directory: string; workspaceID?: string }
  settled: boolean
  timer?: ReturnType<typeof setTimeout>
}

function formatCommand(command?: string, args?: string[]): string {
  if (!command) return ""
  if (!args?.length) return command
  const rest = args[0] === command ? args.slice(1) : args
  return rest.length ? `${command} ${rest.join(" ")}` : command
}

function isConcreteHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, "$1")
  if (bare.includes(":")) return /^[0-9a-f:.]+$/i.test(bare) && bare.split(":").length > 2
  return bare.length <= 253 && bare.split(".").every((label) => label.length <= 63 && /^[a-z0-9_-]+$/i.test(label))
}

function askCopy(ask: AskEvent): { title: string; subject: string; notify: string } {
  const project = path.basename(ask.root) || ask.root
  if (ask.kind === "endpoint") {
    const route = ask.route ?? ""
    const subject = `${ask.method ?? "REQUEST"} ${ask.upstream ? `${ask.upstream}${ask.path ?? ""}` : `${route}${ask.path ?? ""}`}`
    return {
      title: `Corral: allow ${route} write? (${project})`,
      subject,
      notify: `${project} wants to send ${ask.method ?? ""} ${ask.path ?? ""} to ${route}`,
    }
  }
  if (ask.kind === "tool") {
    const tool = ask.command ?? ""
    const subject = formatCommand(tool, ask.args)
    return {
      title: `Corral: allow ${tool}? (${project})`,
      subject,
      notify: `${project} wants to use ${tool}`,
    }
  }
  if (ask.kind === "command") {
    const subject = formatCommand(ask.command, ask.args)
    return {
      title: `Corral: allow CLI tool? (${project})`,
      subject,
      notify: `${project} wants to run ${ask.command ?? ""}`,
    }
  }
  const target = `${ask.host ?? ""}:${ask.port ?? ""}`
  return {
    title: `Corral: allow network access? (${project})`,
    subject: target,
    notify: `${project} wants to connect to ${target}`,
  }
}

function buildOptions(ask: AskEvent) {
  const subject = askCopy(ask).subject
  const canRemember =
    ask.kind === "tool" ||
    ask.kind === "command" ||
    ask.kind === "endpoint" ||
    Boolean(ask.host && isConcreteHost(ask.host))
  const sessionLabel = ask.kind === "tool" ? "Allow for this session" : "Allow for this command"
  return [
    { title: "Deny", value: "deny" as Decision, description: subject },
    { title: "Allow once", value: "allow_once" as Decision, description: subject },
    { title: sessionLabel, value: "allow_session" as Decision, description: subject },
    ...(canRemember
      ? [
          { title: "Allow for this project", value: "allow_project" as Decision, description: ask.root },
          { title: "Always allow", value: "always_allow" as Decision, description: "Global policy" },
          { title: "Deny for this project", value: "deny_project" as Decision, description: ask.root },
          { title: "Always deny", value: "always_deny" as Decision, description: "Global policy" },
        ]
      : []),
  ]
}

export function createTuiAskController(context: Pick<TuiContext, "client" | "ui" | "attention" | "location" | "data">) {
  const corral = context.client.rpc(rpcDefinition)
  const queue: PendingAsk[] = []
  const byId = new Map<string, PendingAsk>()
  let activeId: string | null = null
  let closed = false

  const remove = (id: string, clearDialog: boolean) => {
    const entry = byId.get(id)
    if (!entry) return
    entry.settled = true
    if (entry.timer) clearTimeout(entry.timer)
    byId.delete(id)
    const idx = queue.indexOf(entry)
    if (idx !== -1) queue.splice(idx, 1)
    if (activeId === id) {
      activeId = null
      if (clearDialog) context.ui.dialog.clear()
      showNext()
    }
  }

  const answer = async (entry: PendingAsk, decision: Decision) => {
    if (entry.settled) return
    entry.settled = true
    try {
      const result = (await corral.answer({ id: entry.ask.id, decision }, { location: entry.location as any })) as { ok?: boolean }
      if (!result?.ok) {
        context.ui.toast.show({ title: "Corral", message: "This request already expired or was answered", variant: "warning" })
      }
    } catch (error) {
      context.ui.toast.show({
        title: "Corral",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      })
    } finally {
      remove(entry.ask.id, false)
    }
  }

  const showNext = () => {
    if (closed || activeId) return
    const next = queue.find((entry) => !entry.settled)
    if (!next) return
    activeId = next.ask.id
    const copy = askCopy(next.ask)
    void context.ui.dialog
      .select<Decision>({
        title: copy.title,
        placeholder: copy.subject,
        options: buildOptions(next.ask),
      })
      .then((choice) => {
        if (closed || next.settled) return
        // Escape / dismiss denies the request, matching the Desktop dialog.
        return answer(next, choice ?? "deny")
      })
      .catch(() => {
        if (!closed && !next.settled) return answer(next, "deny")
      })
  }

  const enqueue = (ask: AskEvent, location?: { directory?: string; workspaceID?: string }) => {
    if (closed || !ask?.id || byId.has(ask.id)) return
    const directory = location?.directory || ask.root
    const waitMs = Math.max(0, ask.expires - Date.now())
    const entry: PendingAsk = {
      ask,
      location: { directory, ...(location?.workspaceID ? { workspaceID: location.workspaceID } : {}) },
      settled: false,
    }
    entry.timer = setTimeout(() => remove(ask.id, true), waitMs)
    byId.set(ask.id, entry)
    queue.push(entry)

    const copy = askCopy(ask)
    void context.attention
      .notify({
        title: copy.title,
        message: copy.notify,
        notification: { when: "blurred" },
        sound: { name: "permission", when: "blurred" },
      })
      .catch(() => {})

    showNext()
  }

  const stopAsk = corral.events.on("ask", (event) => {
    enqueue(event.data as unknown as AskEvent, event.location as { directory?: string; workspaceID?: string } | undefined)
  })

  const stopSettled = corral.events.on("settled", (event) => {
    const data = event.data as { id?: unknown } | undefined
    if (typeof data?.id === "string") remove(data.id, true)
  })

  const dispose = () => {
    closed = true
    stopAsk()
    stopSettled()
    for (const entry of [...byId.values()]) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    byId.clear()
    queue.length = 0
    if (activeId) {
      activeId = null
      context.ui.dialog.clear()
    }
  }

  return { dispose }
}

export default Plugin.define({
  id: "corral",
  setup(context) {
    const controller = createTuiAskController(context)
    return () => controller.dispose()
  },
})
