import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Plugin, SettingsPage, type Context, type DialogHandle } from "@opencode/plugin/gui"
import { isConcreteHost } from "./host.ts"
import rpcDefinition, {
  type AskEvent,
  type Decision,
  type LogEntry,
  type PolicyResult,
  type PolicyScope,
  type PolicyUpdate,
  type ToolMode,
} from "./rpc.ts"

const PRESETS = ["none", "minimal", "developer", "claude-code", "codex", "opencode", "enterprise"]
const UNKNOWN = ["allow", "ask", "deny"] as const
const TOOL_MODES = ["allow", "ask", "deny"] as const
const LOG_COUNT = 100

const basename = (path: string) => path.split("/").filter(Boolean).pop() ?? path
// The RPC client rejects with a plain `{ type, message }` object.
const message = (error: unknown) =>
  typeof (error as { message?: unknown } | null)?.message === "string" ? (error as { message: string }).message : String(error)
const rpcOf = (ctx: Context) => ctx.client.rpc(rpcDefinition)

type Location = { directory: string }
type TabId = "network" | "filesystem" | "tools" | "logs"

interface Open {
  answered: boolean
  close(): void
}

function formatCommand(command?: string, args?: string[]): string {
  if (!command) return ""
  if (!args?.length) return command
  const rest = args[0] === command ? args.slice(1) : args
  return rest.length ? `${command} ${rest.join(" ")}` : command
}

function AskDialog(props: { ctx: Context; ask: AskEvent; location: Location; entry: Open; dialog: DialogHandle }) {
  const { ctx, ask, location, entry } = props
  const [busy, setBusy] = createSignal(false)
  const isCommand = ask.kind === "command"
  const subject = isCommand ? formatCommand(ask.command, ask.args) : `${ask.host}:${ask.port}`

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
      title={ctx.t(isCommand ? "ask.commandTitle" : "ask.title")}
      description={ctx.t(isCommand ? "ask.commandDescription" : "ask.description", { project: basename(ask.root), root: ask.root })}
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
      <code style={{ "font-weight": "600", "word-break": "break-all" }}>{subject}</code>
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
  const isCommand = ask.kind === "command"
  void ctx.attention.notify({
    title: ctx.t(isCommand ? "ask.commandTitle" : "ask.title"),
    message: isCommand
      ? ctx.t("ask.commandNotify", { command: ask.command ?? "", project: basename(ask.root) })
      : ctx.t("ask.notify", { host: `${ask.host}:${ask.port}`, project: basename(ask.root) }),
    id: ask.id,
  })
}

function initialTab(target?: string): TabId {
  if (target === "corral.filesystem") return "filesystem"
  if (target === "corral.tools") return "tools"
  if (target === "corral.logs") return "logs"
  return "network"
}

function Settings(props: { ctx: Context; target?: string }) {
  const { ctx } = props
  const [tab, setTab] = createSignal<TabId>(initialTab(props.target))
  const [policy, setPolicy] = createSignal<PolicyResult>()
  const [log, setLog] = createSignal<LogEntry[]>([])
  const [error, setError] = createSignal("")
  // "global" or a concrete project root directory.
  const [selected, setSelected] = createSignal<string>("global")
  const [host, setHost] = createSignal<Record<"allow" | "deny", string>>({ allow: "", deny: "" })
  const [dirInput, setDirInput] = createSignal<Record<"read" | "write", string>>({ read: "", write: "" })
  const [customTool, setCustomTool] = createSignal("")
  const [customToolMode, setCustomToolMode] = createSignal<ToolMode>("ask")
  const [logFilter, setLogFilter] = createSignal<"all" | "network" | "command">("all")

  const inheritValue = "__inherit__"
  const defaultValue = "__default__"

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
  const isProject = () => activeScope() === "project"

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
  const addHost = (list: "allow" | "deny", name: string) => update({ add: { list, hosts: [name] } })
  const removeHost = (name: string) => update({ forget: [name] })
  const addDir = (access: "read" | "write", dir: string) => update({ addDir: { access, dirs: [dir] } })
  const removeDir = (dir: string) => update({ forgetDir: [dir] })
  const setTool = (name: string, mode: ToolMode | null) => update({ setTool: { name, mode } })

  const pickDir = async (access: "read" | "write") => {
    const picked = await ctx.desktop?.pick({ directory: true, title: ctx.t(`dirs.${access}Title`) })
    const dir = picked?.[0]
    if (dir) await addDir(access, dir)
  }

  onMount(() => {
    const initialRoot = ctx.sessions.current()?.directory ?? availableRoots()[0]
    if (initialRoot) setSelected(initialRoot)
    void refresh(initialRoot)
  })

  const sourceTags = (inConfig?: boolean, inGlobal?: boolean, inProject?: boolean): string | undefined => {
    const tags: string[] = []
    if (inConfig) tags.push(ctx.t("host.fromConfig"))
    if (inGlobal) tags.push(ctx.t("host.fromGlobal"))
    if (inProject) tags.push(ctx.t("host.fromProject"))
    return tags.length ? tags.join(" · ") : undefined
  }

  const HostList = (list: { kind: "allow" | "deny" }) => {
    const names = () => policy()?.merged[list.kind] ?? []
    const removable = (name: string) => {
      const current = policy()
      if (!current) return false
      return isProject() ? Boolean(current.projectOverrides?.[list.kind]?.includes(name)) : Boolean(current.overrides[list.kind]?.includes(name))
    }
    const submit = async () => {
      const name = host()[list.kind].trim()
      if (name && (await addHost(list.kind, name))) setHost({ ...host(), [list.kind]: "" })
    }
    return (
      <ctx.ui.SettingsSection title={ctx.t(`${list.kind}.title`)}>
        <ctx.ui.SettingsRow title={ctx.t("host.add")} description={ctx.t(`${list.kind}.description`)}>
          <div style={{ display: "flex", "flex-wrap": "wrap", "justify-content": "flex-end", gap: "8px", width: "17.5rem", "max-width": "100%" }}>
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
            <ctx.ui.SettingsRow
              title={<code>{name}</code>}
              description={sourceTags(
                policy()?.config[list.kind]?.includes(name),
                policy()?.overrides[list.kind]?.includes(name),
                policy()?.projectOverrides?.[list.kind]?.includes(name),
              )}
            >
              <Show when={removable(name)}>
                <ctx.ui.IconButton icon="close" label={ctx.t("host.remove", { host: name })} onClick={() => void removeHost(name)} />
              </Show>
            </ctx.ui.SettingsRow>
          )}
        </For>
      </ctx.ui.SettingsSection>
    )
  }

  const DirList = (props: { access: "read" | "write" }) => {
    const key = props.access === "read" ? "readDirs" : "writeDirs"
    const dirs = () => policy()?.merged[key] ?? []
    const removable = (dir: string) => {
      const current = policy()
      if (!current) return false
      return isProject() ? Boolean(current.projectOverrides?.[key]?.includes(dir)) : Boolean(current.overrides[key]?.includes(dir))
    }
    const submit = async () => {
      const dir = dirInput()[props.access].trim()
      if (dir && (await addDir(props.access, dir))) setDirInput({ ...dirInput(), [props.access]: "" })
    }
    return (
      <ctx.ui.SettingsSection title={ctx.t(`dirs.${props.access}Title`)}>
        <ctx.ui.SettingsRow title={ctx.t("dirs.add")} description={ctx.t(`dirs.${props.access}Description`)}>
          <div style={{ display: "flex", "flex-wrap": "wrap", "justify-content": "flex-end", gap: "8px", width: "22rem", "max-width": "100%" }}>
            <div style={{ flex: "1 1 10rem", "min-width": "0" }}>
              <ctx.ui.TextInput
                label={ctx.t("dirs.add")}
                placeholder="~/work/shared"
                value={dirInput()[props.access]}
                onInput={(value) => setDirInput({ ...dirInput(), [props.access]: value })}
                onSubmit={submit}
              />
            </div>
            <Show when={ctx.desktop}>
              <ctx.ui.Button variant="ghost-muted" onClick={() => void pickDir(props.access)}>
                {ctx.t("dirs.browse")}
              </ctx.ui.Button>
            </Show>
            <ctx.ui.Button onClick={submit}>{ctx.t("host.addButton")}</ctx.ui.Button>
          </div>
        </ctx.ui.SettingsRow>
        <For each={dirs()} fallback={<ctx.ui.SettingsRow title={ctx.t("host.none")} />}>
          {(dir) => (
            <ctx.ui.SettingsRow
              title={<code style={{ "word-break": "break-all" }}>{dir}</code>}
              description={sourceTags(
                policy()?.config[key]?.includes(dir),
                policy()?.overrides[key]?.includes(dir),
                policy()?.projectOverrides?.[key]?.includes(dir),
              )}
            >
              <Show when={removable(dir)}>
                <ctx.ui.IconButton icon="close" label={ctx.t("host.remove", { host: dir })} onClick={() => void removeDir(dir)} />
              </Show>
            </ctx.ui.SettingsRow>
          )}
        </For>
      </ctx.ui.SettingsSection>
    )
  }

  const ToolsView = () => {
    const current = () => policy()
    const presets = () => current()?.toolPresets ?? []
    const presetMap = () => new Map(presets().map((p) => [p.name, p]))
    const configuredNames = () => {
      const c = current()
      if (!c) return []
      const names = new Set<string>([
        ...Object.keys(c.config.tools ?? {}),
        ...Object.keys(c.overrides.tools ?? {}),
        ...Object.keys(c.projectOverrides?.tools ?? {}),
      ])
      return [...names].sort()
    }
    const availablePresets = () => {
      const configured = new Set(configuredNames())
      return presets().filter((preset) => !configured.has(preset.name))
    }
    const globalModeOf = (name: string): ToolMode | undefined => current()?.overrides.tools?.[name] ?? current()?.config.tools?.[name]
    const valueOf = (name: string): string => {
      const c = current()
      if (!c) return defaultValue
      if (isProject()) return c.projectOverrides?.tools?.[name] ?? inheritValue
      return c.overrides.tools?.[name] ?? c.config.tools?.[name] ?? defaultValue
    }
    const optionsOf = (name: string) => {
      const globalMode = globalModeOf(name)
      const inheritedLabel = globalMode ? ctx.t(`tools.mode.${globalMode}`) : ctx.t("tools.mode.default")
      return [
        isProject()
          ? { value: inheritValue, label: ctx.t("scope.inherit", { value: inheritedLabel }) }
          : { value: defaultValue, label: ctx.t("tools.mode.remove") },
        ...TOOL_MODES.map((m) => ({ value: m, label: ctx.t(`tools.mode.${m}`) })),
      ]
    }
    const onChangeMode = (name: string, next: string) => {
      const mode = next === inheritValue || next === defaultValue ? null : (next as ToolMode)
      void setTool(name, mode)
    }
    const addCustom = async () => {
      const name = customTool().trim()
      if (!name) return
      if (await setTool(name, customToolMode())) setCustomTool("")
    }

    return (
      <ctx.ui.SettingsSection title={ctx.t("tools.title")}>
        <ctx.ui.SettingsRow title={ctx.t("tools.addTitle")} description={ctx.t("tools.addDescription")}>
          <div style={{ display: "flex", "flex-wrap": "wrap", "justify-content": "flex-end", gap: "8px", width: "22rem", "max-width": "100%" }}>
            <div style={{ flex: "1 1 8rem", "min-width": "0" }}>
              <ctx.ui.TextInput
                label={ctx.t("tools.addTitle")}
                placeholder="aws, glab, stripe…"
                value={customTool()}
                onInput={setCustomTool}
                onSubmit={() => void addCustom()}
              />
            </div>
            <ctx.ui.Select
              label={ctx.t("tools.modeLabel")}
              options={TOOL_MODES.map((m) => ({ value: m, label: ctx.t(`tools.mode.${m}`) }))}
              value={customToolMode()}
              onChange={(next) => setCustomToolMode(next as ToolMode)}
            />
            <ctx.ui.Button onClick={() => void addCustom()}>{ctx.t("host.addButton")}</ctx.ui.Button>
          </div>
        </ctx.ui.SettingsRow>
        <Show when={availablePresets().length > 0}>
          <ctx.ui.SettingsRow title={ctx.t("tools.quickAddTitle")} description={ctx.t("tools.quickAddDescription")}>
            <div style={{ display: "flex", "flex-wrap": "wrap", "justify-content": "flex-end", gap: "6px" }}>
              <For each={availablePresets()}>
                {(preset) => (
                  <ctx.ui.Button
                    size="small"
                    variant="ghost-muted"
                    onClick={() => void setTool(preset.name, customToolMode())}
                  >
                    {`+ ${preset.name}`}
                  </ctx.ui.Button>
                )}
              </For>
            </div>
          </ctx.ui.SettingsRow>
        </Show>
        <For each={configuredNames()} fallback={<ctx.ui.SettingsRow title={ctx.t("host.none")} />}>
          {(name) => {
            const preset = () => presetMap().get(name)
            const desc = () => {
              const parts: string[] = []
              if (preset()) parts.push(preset()!.description)
              const tags = sourceTags(
                Boolean(current()?.config.tools?.[name]),
                Boolean(current()?.overrides.tools?.[name]),
                Boolean(current()?.projectOverrides?.tools?.[name]),
              )
              if (tags) parts.push(tags)
              return parts.length ? parts.join(" · ") : undefined
            }
            return (
              <ctx.ui.SettingsRow
                title={
                  <span>
                    <code>{name}</code>
                    {preset() && !preset()!.installed ? ` · ${ctx.t("tools.notInstalled")}` : ""}
                  </span>
                }
                description={desc()}
              >
                <ctx.ui.Select label={name} options={optionsOf(name)} value={valueOf(name)} onChange={(next) => onChangeMode(name, next)} />
              </ctx.ui.SettingsRow>
            )
          }}
        </For>
      </ctx.ui.SettingsSection>
    )
  }

  const LogsView = () => {
    const filtered = () => {
      const f = logFilter()
      return log().filter((entry) => {
        const kind = entry.kind ?? "network"
        return f === "all" || kind === f
      })
    }
    return (
      <ctx.ui.SettingsSection title={ctx.t("log.title")}>
        <ctx.ui.SettingsRow title={ctx.t("log.filterTitle")} description={ctx.t("log.filterDescription")}>
          <ctx.ui.Select
            label={ctx.t("log.filterTitle")}
            options={[
              { value: "all", label: ctx.t("log.filterAll") },
              { value: "network", label: ctx.t("log.filterNetwork") },
              { value: "command", label: ctx.t("log.filterCommand") },
            ]}
            value={logFilter()}
            onChange={(next) => setLogFilter(next as "all" | "network" | "command")}
          />
        </ctx.ui.SettingsRow>
        <For each={filtered()} fallback={<ctx.ui.SettingsRow title={ctx.t("log.none")} />}>
          {(entry) => {
            const isCmd = entry.kind === "command"
            const label = isCmd ? formatCommand(entry.command, entry.args) : `${entry.host}:${entry.port}`
            return (
              <ctx.ui.SettingsRow
                title={<code style={{ "word-break": "break-all" }}>{label}</code>}
                description={`${new Date(entry.time).toLocaleString(ctx.locale.locale())} · ${entry.decision} · ${basename(entry.root)}`}
              >
                <Show when={!isCmd && entry.host && isConcreteHost(entry.host)}>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <ctx.ui.Button size="small" onClick={() => void addHost("allow", entry.host!)}>
                      {ctx.t("log.allow")}
                    </ctx.ui.Button>
                    <ctx.ui.Button size="small" onClick={() => void addHost("deny", entry.host!)}>
                      {ctx.t("log.deny")}
                    </ctx.ui.Button>
                  </div>
                </Show>
                <Show when={isCmd && entry.command}>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <ctx.ui.Button size="small" onClick={() => void setTool(entry.command!, "allow")}>
                      {ctx.t("log.allow")}
                    </ctx.ui.Button>
                    <ctx.ui.Button size="small" onClick={() => void setTool(entry.command!, "deny")}>
                      {ctx.t("log.deny")}
                    </ctx.ui.Button>
                  </div>
                </Show>
              </ctx.ui.SettingsRow>
            )
          }}
        </For>
      </ctx.ui.SettingsSection>
    )
  }

  const tabs: { id: TabId; label: string }[] = [
    { id: "network", label: ctx.t("tab.network") },
    { id: "filesystem", label: ctx.t("tab.filesystem") },
    { id: "tools", label: ctx.t("tab.tools") },
    { id: "logs", label: ctx.t("tab.logs") },
  ]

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
      <div style={{ display: "flex", "flex-wrap": "wrap", gap: "8px", "margin-bottom": "12px" }}>
        <For each={tabs}>
          {(item) => (
            <ctx.ui.Button variant={tab() === item.id ? "contrast" : "ghost-muted"} size="small" onClick={() => setTab(item.id)}>
              {item.label}
            </ctx.ui.Button>
          )}
        </For>
      </div>

      <Show when={error()}>
        <p role="alert" style={{ color: "var(--text-critical, #d33)" }}>
          {error()}
        </p>
      </Show>

      <Show when={tab() !== "logs"}>
        <ctx.ui.SettingsSection title={ctx.t("scope.sectionTitle")}>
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
        </ctx.ui.SettingsSection>
      </Show>

      <Show when={policy()}>
        {(current) => {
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
              <Show when={tab() === "network"}>
                <ctx.ui.SettingsSection title={ctx.t("network.title")}>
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
              </Show>

              <Show when={tab() === "filesystem"}>
                <DirList access="read" />
                <DirList access="write" />
                <ctx.ui.SettingsSection title={ctx.t("dirs.effectiveTitle")}>
                  <For each={current().sandboxPaths ?? []}>
                    {(entry) => (
                      <ctx.ui.SettingsRow
                        title={<code style={{ "word-break": "break-all" }}>{entry.path}</code>}
                        description={entry.reason}
                      >
                        <code style={{ "font-size": "12px", opacity: "0.85" }}>{ctx.t(`dirs.access.${entry.access}`)}</code>
                      </ctx.ui.SettingsRow>
                    )}
                  </For>
                </ctx.ui.SettingsSection>
              </Show>

              <Show when={tab() === "tools"}>
                <ToolsView />
              </Show>

              <Show when={tab() === "logs"}>
                <LogsView />
              </Show>
            </>
          )
        }}
      </Show>
    </ctx.ui.SettingsLayout>
  )
}

export default Plugin.define({
  i18n: {
    en: {
      title: "Corral",
      description: "Sandbox policy for commands and file tools the agent runs.",
      refresh: "Refresh",
      "tab.network": "Network",
      "tab.filesystem": "Directories",
      "tab.tools": "CLI Tools",
      "tab.logs": "Access Log",
      "ask.title": "Allow network access?",
      "ask.description": "A command in {{project}} wants to connect. {{root}}",
      "ask.notify": "{{project}} wants to connect to {{host}}",
      "ask.commandTitle": "Allow CLI tool?",
      "ask.commandDescription": "A command in {{project}} wants to run a mediated CLI tool. {{root}}",
      "ask.commandNotify": "{{project}} wants to run {{command}}",
      "ask.deny": "Deny",
      "ask.once": "Allow once",
      "ask.session": "Allow for this command",
      "ask.project": "Allow for this project",
      "ask.alwaysAllow": "Always allow",
      "ask.alwaysDeny": "Always deny",
      "ask.expired": "This request already expired or was answered",
      "scope.sectionTitle": "Policy scope",
      "scope.title": "Scope",
      "scope.project": "This project ({{project}})",
      "scope.global": "Global",
      "scope.projectDescription": "Overrides for {{project}} ({{root}}).",
      "scope.globalDescription": "Default overrides shared across all projects.",
      "scope.inherit": "Inherit global ({{value}})",
      "network.title": "Network",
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
      "dirs.add": "Add directory",
      "dirs.browse": "Browse…",
      "dirs.readTitle": "Extra read-only directories",
      "dirs.readDescription": "Additional directories the sandbox may read (applied immediately on next tool call).",
      "dirs.writeTitle": "Extra writable directories",
      "dirs.writeDescription": "Additional directories the sandbox may read and write. Protected paths remain denied.",
      "dirs.effectiveTitle": "Effective sandbox boundaries",
      "dirs.access.readwrite": "read / write",
      "dirs.access.readonly": "read-only",
      "dirs.access.denied": "denied",
      "tools.title": "CLI tools",
      "tools.addTitle": "Add tool",
      "tools.addDescription": "Mediate an executable on PATH in its own sub-sandbox (Allow, Ask, or Deny).",
      "tools.quickAddTitle": "Presets",
      "tools.quickAddDescription": "Add a preconfigured tool with its credential directories and macOS keychain access isolated to that tool.",
      "tools.modeLabel": "Mode",
      "tools.notInstalled": "not on PATH",
      "tools.mode.default": "Not mediated",
      "tools.mode.remove": "Remove",
      "tools.mode.allow": "Allow",
      "tools.mode.ask": "Ask",
      "tools.mode.deny": "Deny",
      "log.title": "Recent decisions",
      "log.filterTitle": "Filter",
      "log.filterDescription": "Show network, CLI tool, or all access decisions.",
      "log.filterAll": "All",
      "log.filterNetwork": "Network",
      "log.filterCommand": "CLI tools",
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
        { id: "corral", title: ctx.t("title"), description: ctx.t("description"), keywords: "network sandbox firewall hosts directories tools" },
        { id: "corral.preset", title: ctx.t("preset.title") },
        { id: "corral.unknown", title: ctx.t("unknown.title") },
        { id: "corral.localhost", title: ctx.t("localhost.title") },
        { id: "corral.filesystem", title: ctx.t("tab.filesystem"), keywords: "directories paths read write" },
        { id: "corral.tools", title: ctx.t("tab.tools"), keywords: "cli tools aws glab gh kubectl terraform" },
        { id: "corral.logs", title: ctx.t("tab.logs"), keywords: "access log decisions history" },
      ],
      render: ({ target }) => <Settings ctx={ctx} target={target} />,
    }))
  },
})
