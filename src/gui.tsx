import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Plugin, SettingsPage, type Context, type DialogHandle } from "@opencode/plugin/gui"
import { isConcreteHost } from "./host.ts"
import rpcDefinition, { type AskEvent, type Decision, type LogEntry, type PolicyResult, type PolicyScope, type PolicyUpdate } from "./rpc.ts"

const PRESETS = ["none", "minimal", "developer", "claude-code", "codex", "opencode", "enterprise"]
const UNKNOWN = ["allow", "ask", "deny"] as const
const LOG_COUNT = 50

const basename = (path: string) => path.split("/").filter(Boolean).pop() ?? path
// The RPC client rejects with a plain `{ type, message }` object.
const message = (error: unknown) =>
  typeof (error as { message?: unknown } | null)?.message === "string" ? (error as { message: string }).message : String(error)
const rpcOf = (ctx: Context) => ctx.client.rpc(rpcDefinition)

type Location = { directory: string }

interface Open {
  answered: boolean
  close(): void
}

function AskDialog(props: { ctx: Context; ask: AskEvent; location: Location; entry: Open; dialog: DialogHandle }) {
  const { ctx, ask, location, entry } = props
  const [busy, setBusy] = createSignal(false)
  const answer = (decision: Decision) => {
    if (entry.answered) return
    entry.answered = true
    setBusy(true)
    const toast = (description: string) => ctx.toast.show({ title: ctx.t("title"), description, variant: "error" })
    // Each location runs its own plugin instance, so the answer must go where the ask came from.
    rpcOf(ctx)
      .answer({ id: ask.id, decision }, { location })
      .then((result) => {
        if (!(result as { ok?: boolean }).ok) toast(ctx.t("ask.expired"))
      })
      .catch((error) => toast(message(error)))
      .finally(() => props.dialog.close())
  }
  // Dismissing the dialog (Escape, click outside) denies.
  onCleanup(() => {
    if (!entry.answered) answer("deny")
  })
  return (
    <ctx.ui.Dialog
      title={ctx.t("ask.title")}
      description={ctx.t("ask.description", { project: basename(ask.root), root: ask.root })}
      footer={
        <>
          <ctx.ui.Button variant="ghost-muted" disabled={busy()} onClick={() => answer("always_deny")}>
            {ctx.t("ask.alwaysDeny")}
          </ctx.ui.Button>
          <ctx.ui.Button autofocus disabled={busy()} onClick={() => answer("deny")}>
            {ctx.t("ask.deny")}
          </ctx.ui.Button>
          <ctx.ui.Button disabled={busy()} onClick={() => answer("allow_once")}>
            {ctx.t("ask.once")}
          </ctx.ui.Button>
          <ctx.ui.Button disabled={busy()} onClick={() => answer("allow_session")}>
            {ctx.t("ask.session")}
          </ctx.ui.Button>
          <ctx.ui.Button disabled={busy()} onClick={() => answer("allow_project")}>
            {ctx.t("ask.project")}
          </ctx.ui.Button>
          <ctx.ui.Button variant="contrast" disabled={busy()} onClick={() => answer("always_allow")}>
            {ctx.t("ask.alwaysAllow")}
          </ctx.ui.Button>
        </>
      }
    >
      <code style={{ "font-weight": "600", "word-break": "break-all" }}>
        {ask.host}:{ask.port}
      </code>
    </ctx.ui.Dialog>
  )
}

function showAsk(ctx: Context, ask: AskEvent, location: Location, open: Map<string, Open>) {
  if (open.has(ask.id)) return
  const timer = setTimeout(() => entry.close(), Math.max(0, ask.expires - Date.now()))
  let dialog: DialogHandle | undefined
  const entry: Open = {
    answered: false,
    close: () => {
      entry.answered = true
      clearTimeout(timer)
      open.delete(ask.id)
      dialog?.close()
    },
  }
  open.set(ask.id, entry)
  dialog = ctx.dialogs.open((handle) => <AskDialog ctx={ctx} ask={ask} location={location} entry={entry} dialog={handle} />)
  void ctx.attention.notify({
    title: ctx.t("ask.title"),
    message: ctx.t("ask.notify", { host: `${ask.host}:${ask.port}`, project: basename(ask.root) }),
    id: ask.id,
  })
}

function Settings(props: { ctx: Context }) {
  const { ctx } = props
  const [policy, setPolicy] = createSignal<PolicyResult>()
  const [log, setLog] = createSignal<LogEntry[]>([])
  const [error, setError] = createSignal("")
  // "global" or a concrete project root directory.
  const [selected, setSelected] = createSignal<string>("global")
  const [host, setHost] = createSignal<Record<"allow" | "deny", string>>({ allow: "", deny: "" })

  const inheritValue = "__inherit__"

  const availableRoots = (): string[] => {
    const seen = new Set<string>()
    const add = (dir: string | undefined) => {
      if (dir && dir.startsWith("/") && dir !== "/") seen.add(dir)
    }
    const cur = ctx.sessions.current()
    add(cur?.directory)
    for (const s of ctx.sessions.list()) {
      const dir = (s.location as { directory?: string } | undefined)?.directory
      add(dir)
    }
    add(policy()?.root)
    for (const entry of log()) add(entry.root)
    return [...seen]
  }

  const activeScope = (): PolicyScope => (selected() === "global" ? "global" : "project")
  const selectedRoot = (): string | undefined => (selected() === "global" ? undefined : selected())

  const refresh = async (targetRoot?: string) => {
    try {
      const rpc = rpcOf(ctx)
      const rootArg = targetRoot ?? selectedRoot()
      const [next, recent] = await Promise.all([rpc.policy(rootArg ? { root: rootArg } : {}), rpc.log({ count: LOG_COUNT })])
      const result = next as PolicyResult
      setPolicy(result)
      setLog((recent as { entries: LogEntry[] }).entries.toReversed())
      setError("")
    } catch (e) {
      setError(message(e))
    }
  }
  const update = async (patch: PolicyUpdate): Promise<boolean> => {
    try {
      const rootArg = selectedRoot()
      setPolicy((await rpcOf(ctx).update({ scope: activeScope(), ...(rootArg ? { root: rootArg } : {}), ...patch })) as PolicyResult)
      setError("")
      void refresh(rootArg)
      return true
    } catch (e) {
      setError(message(e))
      return false
    }
  }
  // Adding to one list moves the host out of the other, like `corral net allow|deny`.
  const add = (list: "allow" | "deny", name: string) => update({ add: { list, hosts: [name] } })
  const remove = (name: string) => update({ forget: [name] })

  onMount(() => {
    const initialRoot = ctx.sessions.current()?.directory ?? availableRoots()[0]
    if (initialRoot) setSelected(initialRoot)
    void refresh(initialRoot)
  })

  const HostList = (list: { kind: "allow" | "deny" }) => {
    const names = () => policy()?.merged[list.kind] ?? []
    const removable = (name: string) => {
      const current = policy()
      if (!current) return false
      return activeScope() === "project" ? Boolean(current.projectOverrides?.[list.kind]?.includes(name)) : Boolean(current.overrides[list.kind]?.includes(name))
    }
    const sourceLabel = (name: string) => {
      const current = policy()
      if (!current) return undefined
      const tags: string[] = []
      if (current.config[list.kind]?.includes(name)) tags.push(ctx.t("host.fromConfig"))
      if (current.overrides[list.kind]?.includes(name)) tags.push(ctx.t("host.fromGlobal"))
      if (current.projectOverrides?.[list.kind]?.includes(name)) tags.push(ctx.t("host.fromProject"))
      return tags.length ? tags.join(" · ") : undefined
    }
    const submit = async () => {
      const name = host()[list.kind].trim()
      if (name && (await add(list.kind, name))) setHost({ ...host(), [list.kind]: "" })
    }
    return (
      <ctx.ui.SettingsSection title={ctx.t(`${list.kind}.title`)}>
        <ctx.ui.SettingsRow title={ctx.t("host.add")} description={ctx.t(`${list.kind}.description`)}>
          <div
            style={{
              display: "flex",
              "flex-wrap": "wrap",
              "justify-content": "flex-end",
              gap: "8px",
              width: "17.5rem",
              "max-width": "100%",
            }}
          >
            <div style={{ flex: "1 1 10rem", "min-width": "0" }}>
              <ctx.ui.TextInput
                label={ctx.t("host.add")}
                placeholder="*.example.com"
                value={host()[list.kind]}
                onInput={(value) => setHost({ ...host(), [list.kind]: value })}
                onSubmit={submit}
              />
            </div>
            <ctx.ui.Button onClick={submit}>{ctx.t("host.addButton")}</ctx.ui.Button>
          </div>
        </ctx.ui.SettingsRow>
        <For each={names()} fallback={<ctx.ui.SettingsRow title={ctx.t("host.none")} />}>
          {(name) => (
            <ctx.ui.SettingsRow title={<code>{name}</code>} description={sourceLabel(name)}>
              <Show when={removable(name)}>
                <ctx.ui.IconButton icon="close" label={ctx.t("host.remove", { host: name })} onClick={() => void remove(name)} />
              </Show>
            </ctx.ui.SettingsRow>
          )}
        </For>
      </ctx.ui.SettingsSection>
    )
  }

  return (
    <ctx.ui.SettingsLayout
      title={ctx.t("title")}
      description={ctx.t("description")}
      actions={
        <ctx.ui.Button icon="refresh" onClick={() => void refresh()}>
          {ctx.t("refresh")}
        </ctx.ui.Button>
      }
    >
      <Show when={error()}>
        <p role="alert" style={{ color: "var(--text-critical, #d33)" }}>
          {error()}
        </p>
      </Show>
      <Show when={policy()}>
        {(current) => {
          const isProject = () => activeScope() === "project"
          const globalPreset = () => current().overrides.preset ?? current().config.preset ?? "developer"
          const globalUnknown = () => current().overrides.unknown ?? current().config.unknown ?? "allow"
          const globalLocalhost = () => current().overrides.localhost ?? current().config.localhost ?? true
          const presetValue = () => (isProject() ? (current().projectOverrides?.preset ?? inheritValue) : globalPreset())
          const unknownValue = () => (isProject() ? (current().projectOverrides?.unknown ?? inheritValue) : globalUnknown())
          const localhostValue = () =>
            isProject()
              ? current().projectOverrides?.localhost === undefined
                ? inheritValue
                : current().projectOverrides.localhost
                  ? "on"
                  : "off"
              : globalLocalhost()
                ? "on"
                : "off"

          return (
            <>
              <ctx.ui.SettingsSection title={ctx.t("network.title")}>
                <ctx.ui.SettingsRow
                  id="corral.scope"
                  title={ctx.t("scope.title")}
                  description={
                    isProject() && selectedRoot()
                      ? ctx.t("scope.projectDescription", { project: basename(selectedRoot()!), root: selectedRoot()! })
                      : ctx.t("scope.globalDescription")
                  }
                >
                  <ctx.ui.Select
                    label={ctx.t("scope.title")}
                    options={[
                      { value: "global", label: ctx.t("scope.global") },
                      ...availableRoots().map((dir) => ({ value: dir, label: ctx.t("scope.project", { project: basename(dir) }) })),
                    ]}
                    value={selected()}
                    onChange={(next) => {
                      setSelected(next)
                      void refresh(next === "global" ? undefined : next)
                    }}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow id="corral.preset" title={ctx.t("preset.title")} description={ctx.t("preset.description")}>
                  <ctx.ui.Select
                    label={ctx.t("preset.title")}
                    options={[
                      ...(isProject() ? [{ value: inheritValue, label: ctx.t("scope.inherit", { value: globalPreset() }) }] : []),
                      ...PRESETS.map((value) => ({ value, label: value })),
                    ]}
                    value={presetValue()}
                    onChange={(preset) => void update({ preset: preset === inheritValue ? null : preset })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow id="corral.unknown" title={ctx.t("unknown.title")} description={ctx.t("unknown.description")}>
                  <ctx.ui.Select
                    label={ctx.t("unknown.title")}
                    options={[
                      ...(isProject() ? [{ value: inheritValue, label: ctx.t("scope.inherit", { value: ctx.t(`unknown.${globalUnknown()}`) }) }] : []),
                      ...UNKNOWN.map((value) => ({ value, label: ctx.t(`unknown.${value}`) })),
                    ]}
                    value={unknownValue()}
                    onChange={(unknown) => void update({ unknown: unknown === inheritValue ? null : (unknown as "allow" | "ask" | "deny") })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow id="corral.localhost" title={ctx.t("localhost.title")} description={ctx.t("localhost.description")}>
                  <Show
                    when={isProject()}
                    fallback={
                      <ctx.ui.Switch
                        label={ctx.t("localhost.title")}
                        hideLabel
                        checked={globalLocalhost()}
                        onChange={(localhost) => void update({ localhost })}
                      />
                    }
                  >
                    <ctx.ui.Select
                      label={ctx.t("localhost.title")}
                      options={[
                        { value: inheritValue, label: ctx.t("scope.inherit", { value: ctx.t(globalLocalhost() ? "localhost.on" : "localhost.off") }) },
                        { value: "on", label: ctx.t("localhost.on") },
                        { value: "off", label: ctx.t("localhost.off") },
                      ]}
                      value={localhostValue()}
                      onChange={(value) => void update({ localhost: value === inheritValue ? null : value === "on" })}
                    />
                  </Show>
                </ctx.ui.SettingsRow>
              </ctx.ui.SettingsSection>
              <HostList kind="allow" />
              <HostList kind="deny" />
            </>
          )
        }}
      </Show>
      <ctx.ui.SettingsSection title={ctx.t("log.title")}>
        <For each={log()} fallback={<ctx.ui.SettingsRow title={ctx.t("log.none")} />}>
          {(entry) => (
            <ctx.ui.SettingsRow
              title={
                <code>
                  {entry.host}:{entry.port}
                </code>
              }
              description={`${new Date(entry.time).toLocaleString(ctx.locale.locale())} · ${entry.decision} · ${basename(entry.root)}`}
            >
              <Show when={isConcreteHost(entry.host)}>
                <div style={{ display: "flex", gap: "8px" }}>
                  <ctx.ui.Button size="small" onClick={() => void add("allow", entry.host)}>
                    {ctx.t("log.allow")}
                  </ctx.ui.Button>
                  <ctx.ui.Button size="small" onClick={() => void add("deny", entry.host)}>
                    {ctx.t("log.deny")}
                  </ctx.ui.Button>
                </div>
              </Show>
            </ctx.ui.SettingsRow>
          )}
        </For>
      </ctx.ui.SettingsSection>
    </ctx.ui.SettingsLayout>
  )
}

export default Plugin.define({
  i18n: {
    en: {
      title: "Corral",
      description: "Network policy for commands the agent runs in the sandbox.",
      refresh: "Refresh",
      "ask.title": "Allow network access?",
      "ask.description": "A command in {{project}} wants to connect. {{root}}",
      "ask.notify": "{{project}} wants to connect to {{host}}",
      "ask.deny": "Deny",
      "ask.once": "Allow once",
      "ask.session": "Allow for this command",
      "ask.project": "Allow for this project",
      "ask.alwaysAllow": "Always allow",
      "ask.alwaysDeny": "Always deny",
      "ask.expired": "This request already expired or was answered",
      "network.title": "Network",
      "scope.title": "Scope",
      "scope.project": "This project ({{project}})",
      "scope.global": "Global",
      "scope.projectDescription": "Overrides for {{project}} ({{root}}).",
      "scope.globalDescription": "Default overrides shared across all projects.",
      "scope.inherit": "Inherit global ({{value}})",
      "preset.title": "Preset",
      "preset.description": "Hosts the sandbox may reach without asking.",
      "unknown.title": "Other hosts",
      "unknown.description": "What happens to hosts on neither list.",
      "unknown.allow": "Allow and log",
      "unknown.ask": "Ask",
      "unknown.deny": "Deny",
      "localhost.title": "Localhost",
      "localhost.description": "Let sandboxed commands connect to and listen on local ports.",
      "localhost.on": "Allowed",
      "localhost.off": "Blocked",
      "allow.title": "Allowed hosts",
      "allow.description": "Patterns such as example.com or *.example.com.",
      "deny.title": "Denied hosts",
      "deny.description": "Denied hosts win over allowed ones.",
      "host.add": "Add host",
      "host.addButton": "Add",
      "host.remove": "Remove {{host}}",
      "host.none": "None",
      "host.fromConfig": "from config",
      "host.fromGlobal": "global",
      "host.fromProject": "project",
      "log.title": "Recent decisions",
      "log.none": "No decisions yet",
      "log.allow": "Allow",
      "log.deny": "Deny",
    },
  },
  setup(ctx) {
    const open = new Map<string, Open>()
    // ctx.client is replaced when the server restarts, so read it again for every subscription.
    const listen = async (name: "ask" | "settled", handle: (event: { data: Record<string, unknown>; location: Location }) => void) => {
      while (!ctx.signal.aborted) {
        try {
          for await (const event of rpcOf(ctx).events.subscribe(name, { signal: ctx.signal })) handle(event)
        } catch {}
        if (!ctx.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
    void listen("ask", (event) => showAsk(ctx, event.data as unknown as AskEvent, event.location, open))
    void listen("settled", (event) => open.get(event.data.id as string)?.close())
    onCleanup(() => [...open.values()].forEach((entry) => entry.close()))
    ctx.add(SettingsPage, () => ({
      id: "corral",
      title: ctx.t("title"),
      icon: "shield" as const,
      entries: [
        { id: "corral", title: ctx.t("title"), description: ctx.t("description"), keywords: "network sandbox firewall hosts" },
        { id: "corral.preset", title: ctx.t("preset.title") },
        { id: "corral.unknown", title: ctx.t("unknown.title") },
        { id: "corral.localhost", title: ctx.t("localhost.title") },
      ],
      render: () => <Settings ctx={ctx} />,
    }))
  },
})
