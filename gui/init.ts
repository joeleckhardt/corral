import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { basename, formatCommand, isConcreteHost } from "./util"

const PRESETS = ["none", "minimal", "developer", "claude-code", "codex", "opencode", "enterprise"] as const
const UNKNOWN = ["allow", "ask", "deny"] as const
const TOOL_MODES = ["allow", "ask", "deny"] as const
const MCP_MODES = ["sandbox", "host", "deny"] as const
const CREDENTIAL_MODES = ["off", "read", "ask-write", "full"] as const
const BUILTIN_TOOLS = ["execute", "websearch"] as const
const LOG_COUNT = 100
const DEFAULT_VALUE = "__default__"

type Decision = "allow_once" | "allow_session" | "allow_project" | "always_allow" | "deny" | "deny_project" | "always_deny"
type ToolMode = (typeof TOOL_MODES)[number]
type McpMode = (typeof MCP_MODES)[number]
type CredentialMode = (typeof CREDENTIAL_MODES)[number]
type CredentialSource =
  | { type: "keychain" }
  | { type: "op"; ref: string }
  | { type: "command"; command: string[] }
  | { type: "env"; name: string }
type TabId = "network" | "filesystem" | "tools" | "credentials" | "logs"
type LogFilter = "all" | "network" | "command" | "tool" | "endpoint"
type LogSortKey = "time" | "kind" | "target" | "decision" | "project"
type SortDir = "asc" | "desc"

interface CredentialPolicy {
  mode: CredentialMode
  source?: CredentialSource
  upstream?: string
  envVar?: string
  header?: string
  format?: string
  phantomFormat?: string
  allowEndpoints?: string[]
}

interface CredentialPresetInfo {
  name: string
  label: string
  description: string
  upstream: string
  envVar: string
  header: string
  format?: string
  phantomFormat?: string
  captureAvailable: boolean
  captureCommand?: string[]
  keychainStored: boolean
}

interface AskEvent {
  id: string
  kind?: "network" | "command" | "tool" | "endpoint"
  root: string
  host?: string
  port?: number
  command?: string
  args?: string[]
  route?: string
  method?: string
  path?: string
  upstream?: string
  expires: number
}

interface PendingAsk {
  ask: AskEvent
  directory?: string
  serverId?: string
  answered: boolean
  busy: boolean
  timer?: TaskHandle
}

interface PolicyFields {
  preset?: string
  allow?: string[]
  deny?: string[]
  unknown?: "allow" | "ask" | "deny"
  localhost?: boolean
  readDirs?: string[]
  writeDirs?: string[]
  tools?: Record<string, ToolMode>
  mcp?: Record<string, McpMode>
  credentials?: Record<string, CredentialPolicy>
  execute?: ToolMode
  websearch?: ToolMode
}

interface SandboxPathEntry {
  path: string
  access: "readwrite" | "readonly" | "denied"
  reason: string
}

interface PolicyResult {
  root?: string
  config: PolicyFields
  overrides: PolicyFields
  projectOverrides: PolicyFields
  merged: Required<PolicyFields>
  toolPresets?: Array<{ name: string; description: string; installed: boolean }>
  credentialPresets?: CredentialPresetInfo[]
  credentialKeychain?: Record<string, boolean>
  sandboxPaths?: SandboxPathEntry[]
  mcpServers?: Array<{ name: string; type: "local" | "remote"; url?: string }>
}

interface LogEntry {
  kind?: "network" | "command" | "tool" | "endpoint"
  time: string
  decision: string
  host?: string
  port?: number
  command?: string
  args?: string[]
  route?: string
  method?: string
  path?: string
  upstream?: string
  root: string
  mode: string
}

interface HotState {
  tab?: TabId
  selected?: string
  selectedInitialized?: boolean
  customToolMode?: ToolMode
  customMcpMode?: McpMode
  logFilter?: LogFilter
  logSortKey?: LogSortKey
  logSortDir?: SortDir
  effectivePathsOpen?: boolean
}

function rpcError(res: ServerResponse): string {
  if (res.json && typeof res.json.message === "string") return res.json.message
  if (res.error) return res.error
  if (res.text) return res.text
  return `RPC failed (status ${res.status})`
}

function targetTab(target: string | undefined): TabId | null {
  if (target === "corral.filesystem") return "filesystem"
  if (target === "corral.tools" || target === "corral.mcp" || target === "corral.builtin") return "tools"
  if (target === "corral.credentials") return "credentials"
  if (target === "corral.logs") return "logs"
  if (target === "corral.preset" || target === "corral.unknown" || target === "corral.localhost") return "network"
  return null
}

function accessBadgeProps(access: SandboxPathEntry["access"]): Pick<UiBadgeProps, "variant" | "icon"> {
  if (access === "denied") return { variant: "danger", icon: "circle-ban-sign" }
  if (access === "readonly") return { variant: "subtle", icon: "lock" }
  return { variant: "success", icon: "circle-check" }
}

function decisionBadgeVariant(decision: string): UiBadgeProps["variant"] {
  const lower = decision.toLowerCase()
  if (lower.includes("deny") || lower.includes("block")) return "danger"
  if (lower.includes("allow")) return "success"
  if (lower.includes("ask") || lower.includes("expire")) return "warning"
  return "neutral"
}

export default plugin.defineWindow((ctx) => {
  const { App, Server, Sessions, Dialog, Toast, Notifications, Workspace, I18n, System, Layout } = ctx.services

  const changed = ctx.CreateSignal()
  const askChanged = ctx.CreateSignal()
  const statusChanged = ctx.CreateSignal()

  let tab: TabId = "network"
  let selected = "global"
  let selectedInitialized = false
  let policy: PolicyResult | null = null
  let log: LogEntry[] = []
  let error = ""
  let customToolMode: ToolMode = "ask"
  let logFilter: LogFilter = "all"
  let logSortKey: LogSortKey = "time"
  let logSortDir: SortDir = "desc"
  let selectedLogKey: string | undefined = undefined
  let effectivePathsOpen = false
  let customMcpMode: McpMode = "sandbox"
  let lastTarget: string | undefined = undefined
  let loadedOnce = false

  const allowHostEditor = ctx.CreateEditor("")
  const denyHostEditor = ctx.CreateEditor("")
  const readDirEditor = ctx.CreateEditor("")
  const writeDirEditor = ctx.CreateEditor("")
  const customToolEditor = ctx.CreateEditor("")
  const customMcpEditor = ctx.CreateEditor("")
  const customCredNameEditor = ctx.CreateEditor("")
  const customCredUpstreamEditor = ctx.CreateEditor("")
  const customCredEnvEditor = ctx.CreateEditor("")
  const customCredHeaderEditor = ctx.CreateEditor("Authorization")
  const secretTokenEditor = ctx.CreateEditor("")
  let secretDialogName: string | null = null
  let secretDialogBusy = false
  let customCredMode: CredentialMode = "read"
  const secretChanged = ctx.CreateSignal()

  ctx.BindHotState(
    (): HotState => ({
      tab,
      selected,
      selectedInitialized,
      customToolMode,
      customMcpMode,
      logFilter,
      logSortKey,
      logSortDir,
      effectivePathsOpen,
    }),
    (state: HotState | undefined) => {
      if (!state || typeof state !== "object") return
      if (state.tab) tab = state.tab
      if (typeof state.selected === "string") selected = state.selected
      if (typeof state.selectedInitialized === "boolean") selectedInitialized = state.selectedInitialized
      if (state.customToolMode) customToolMode = state.customToolMode
      if (state.customMcpMode) customMcpMode = state.customMcpMode
      if (state.logFilter) logFilter = state.logFilter
      if (state.logSortKey) logSortKey = state.logSortKey
      if (state.logSortDir) logSortDir = state.logSortDir
      if (typeof state.effectivePathsOpen === "boolean") effectivePathsOpen = state.effectivePathsOpen
    },
  )

  async function rpc(method: string, input: Record<string, unknown>, options?: ServerRequestOptions): Promise<any> {
    const res = await Server.RpcAsync("corral", method, input, options)
    if (!res.ok) throw new Error(rpcError(res))
    if (res.json && typeof res.json === "object" && "output" in res.json) return res.json.output
    return res.json
  }

  function availableRoots(): string[] {
    const seen = new Set<string>()
    const add = (dir?: string) => {
      if (dir && dir.startsWith("/") && dir !== "/") seen.add(dir)
    }
    const routed = Sessions.Routed()
    if (routed) add(routed.directory)
    for (const s of Sessions.List()) add(s.directory)
    if (policy) add(policy.root)
    for (const entry of log) add(entry.root)
    return [...seen]
  }

  function activeScope(): "global" | "project" {
    return selected === "global" ? "global" : "project"
  }

  function selectedRoot(): string | undefined {
    return selected === "global" ? undefined : selected
  }

  function isProject(): boolean {
    return activeScope() === "project"
  }

  async function refresh(targetRoot?: string): Promise<void> {
    try {
      const rootArg = targetRoot !== undefined ? targetRoot : selectedRoot()
      const [next, recent] = await Promise.all([
        rpc("policy", rootArg ? { root: rootArg } : {}),
        rpc("log", { count: LOG_COUNT }),
      ])
      policy = next
      log = Array.isArray(recent && recent.entries) ? [...recent.entries].reverse() : []
      error = ""
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    changed.Fire()
  }

  async function update(patch: Record<string, unknown>): Promise<boolean> {
    try {
      const rootArg = selectedRoot()
      const body = Object.assign({ scope: activeScope() }, rootArg ? { root: rootArg } : {}, patch)
      policy = await rpc("update", body)
      error = ""
      changed.Fire()
      task.spawn(() => refresh(rootArg))
      return true
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      changed.Fire()
      return false
    }
  }

  const addHost = (list: "allow" | "deny", name: string) => update({ add: { list, hosts: [name] } })
  const removeHost = (name: string) => update({ forget: [name] })
  const addDir = (access: "read" | "write", dir: string) => update({ addDir: { access, dirs: [dir] } })
  const removeDir = (dir: string) => update({ forgetDir: [dir] })
  const setTool = (name: string, mode: ToolMode | null) => update({ setTool: { name, mode } })
  const setMcp = (name: string, mode: McpMode | null) => update({ setMcp: { name, mode } })
  const setCredential = (name: string, next: CredentialPolicy | null) => update({ setCredential: { name, policy: next } })

  async function saveCredentialSecret(name: string, secret: string): Promise<boolean> {
    secretDialogBusy = true
    secretChanged.Fire()
    try {
      await rpc("setCredentialSecret", { name, secret })
      Toast.Success(I18n.T("title"), I18n.T("credentials.savedToast", { name }))
      await refresh(selectedRoot())
      return true
    } catch (e) {
      Toast.Error(I18n.T("title"), e instanceof Error ? e.message : String(e))
      return false
    } finally {
      secretDialogBusy = false
      secretChanged.Fire()
    }
  }

  async function removeCredentialSecret(name: string): Promise<void> {
    try {
      await rpc("deleteCredentialSecret", { name })
      Toast.Success(I18n.T("title"), I18n.T("credentials.removedToast", { name }))
      await refresh(selectedRoot())
    } catch (e) {
      Toast.Error(I18n.T("title"), e instanceof Error ? e.message : String(e))
    }
  }

  function openSecretDialog(name: string): void {
    secretDialogName = name
    secretTokenEditor.SetText("")
    secretChanged.Fire()
    Dialog.Open("credential-secret", { name })
  }

  async function pickDir(access: "read" | "write"): Promise<void> {
    const dir = await Workspace.PickDirectoryAsync({ title: I18n.T(`dirs.${access}Title`) })
    if (dir) await addDir(access, dir)
  }

  // Approval dialog queue -------------------------------------------------------------------------

  const askQueue: PendingAsk[] = []
  const asksById = new Map<string, PendingAsk>()
  let activeAskId: string | null = null

  function pendingAskCount(): number {
    let count = 0
    for (const entry of askQueue) {
      if (!entry.answered) count++
    }
    return count
  }

  function syncAskUi(): void {
    const pending = pendingAskCount()
    App.SetBadge(pending > 0 ? pending : undefined)
    askChanged.Fire()
  }

  function showNextAsk(): void {
    if (activeAskId && asksById.has(activeAskId)) return
    const next = askQueue.find((entry) => !entry.answered)
    if (!next) {
      activeAskId = null
      if (Dialog.IsOpen("ask")) Dialog.Close()
      syncAskUi()
      return
    }
    activeAskId = next.ask.id
    syncAskUi()
    Dialog.Open("ask", { id: next.ask.id })
  }

  function closeAsk(id: string): void {
    const entry = asksById.get(id)
    if (!entry) return
    entry.answered = true
    if (entry.timer) task.cancel(entry.timer)
    asksById.delete(id)
    const idx = askQueue.indexOf(entry)
    if (idx !== -1) askQueue.splice(idx, 1)
    if (activeAskId === id) {
      activeAskId = null
      if (Dialog.IsOpen("ask")) Dialog.Close()
      showNextAsk()
    } else {
      syncAskUi()
    }
  }

  async function answerAsk(entry: PendingAsk, decision: Decision): Promise<void> {
    if (entry.answered) return
    entry.answered = true
    entry.busy = true
    syncAskUi()
    try {
      const opts: ServerRequestOptions = {}
      if (entry.directory) opts.directory = entry.directory
      if (entry.serverId) opts.server = entry.serverId
      const result = await rpc("answer", { id: entry.ask.id, decision }, opts)
      if (!result || !result.ok) {
        Toast.Error(I18n.T("title"), I18n.T("ask.expired"))
      }
    } catch (e) {
      Toast.Error(I18n.T("title"), e instanceof Error ? e.message : String(e))
    } finally {
      closeAsk(entry.ask.id)
    }
  }

  function askCopy(ask: AskEvent): { title: string; description: string; notify: string; subject: string } {
    const project = basename(ask.root)
    if (ask.kind === "endpoint") {
      const route = ask.route || ""
      const method = ask.method || "REQUEST"
      const target = ask.upstream ? `${ask.upstream}${ask.path || ""}` : `${route}${ask.path || ""}`
      return {
        title: I18n.T("ask.endpointTitle", { route }),
        description: I18n.T("ask.endpointDescription", { route, project, root: ask.root }),
        notify: I18n.T("ask.endpointNotify", { route, method, path: ask.path || "", project }),
        subject: `${method} ${target}`,
      }
    }
    if (ask.kind === "tool") {
      const tool = ask.command || ""
      return {
        title: I18n.T("ask.toolTitle", { tool }),
        description: I18n.T("ask.toolDescription", { tool, project, root: ask.root }),
        notify: I18n.T("ask.toolNotify", { tool, project }),
        subject: formatCommand(tool, ask.args),
      }
    }
    if (ask.kind === "command") {
      return {
        title: I18n.T("ask.commandTitle"),
        description: I18n.T("ask.commandDescription", { project, root: ask.root }),
        notify: I18n.T("ask.commandNotify", { command: ask.command || "", project }),
        subject: formatCommand(ask.command, ask.args),
      }
    }
    return {
      title: I18n.T("ask.title"),
      description: I18n.T("ask.description", { project, root: ask.root }),
      notify: I18n.T("ask.notify", { host: `${ask.host}:${ask.port}`, project }),
      subject: `${ask.host}:${ask.port}`,
    }
  }

  function enqueueAsk(ask: AskEvent, directory?: string, serverId?: string): void {
    if (!ask || !ask.id || asksById.has(ask.id)) return
    const waitSeconds = Math.max(0, (ask.expires - System.Now()) / 1000)
    const entry: PendingAsk = {
      ask,
      directory: directory || ask.root,
      serverId,
      answered: false,
      busy: false,
    }
    entry.timer = task.delay(waitSeconds, () => closeAsk(ask.id))
    asksById.set(ask.id, entry)
    askQueue.push(entry)

    const copy = askCopy(ask)
    Notifications.Notify({
      id: ask.id,
      title: copy.title,
      body: copy.notify,
    })

    if (activeAskId && asksById.has(activeAskId)) {
      syncAskUi()
    } else {
      showNextAsk()
    }
  }

  Server.OnEvent("rpc.corral.ask", { allServers: true }).Connect((event) => {
    enqueueAsk(event.data as AskEvent, event.directory, event.server ?? event.serverId)
  })

  Server.OnEvent("rpc.corral.settled", { allServers: true }).Connect((event) => {
    if (event.data && typeof event.data.id === "string") {
      closeAsk(event.data.id)
    }
  })

  ctx.Disposing.Connect(() => {
    for (const entry of [...asksById.values()]) {
      if (entry.timer) task.cancel(entry.timer)
    }
    asksById.clear()
    askQueue.length = 0
    activeAskId = null
    App.SetBadge(undefined)
  })

  // Per-location active status probe --------------------------------------------------------------

  const activeByLocation = new Map<string, boolean>()
  const probingLocations = new Set<string>()

  function locationKey(server: string | undefined, directory: string): string {
    return `${server || ""}\0${directory}`
  }

  function currentLocation(): { server?: string; directory?: string } {
    const routed = Sessions.Routed()
    if (routed && routed.directory) return { server: routed.serverId, directory: routed.directory }
    const route = App.Route()
    if (route && route.directory) return { server: route.server, directory: route.directory }
    return {}
  }

  function probeLocation(server: string | undefined, directory: string): void {
    const key = locationKey(server, directory)
    if (probingLocations.has(key)) return
    probingLocations.add(key)
    task.spawn(async () => {
      try {
        const opts: ServerRequestOptions = { directory }
        if (server) opts.server = server
        const res = await Server.RpcAsync("corral", "policy", { root: directory }, opts)
        const next = Boolean(res.ok)
        if (activeByLocation.get(key) !== next) {
          activeByLocation.set(key, next)
          statusChanged.Fire()
        }
      } catch {
        if (activeByLocation.get(key) !== false) {
          activeByLocation.set(key, false)
          statusChanged.Fire()
        }
      } finally {
        probingLocations.delete(key)
      }
    })
  }

  function activeForCurrentLocation(): boolean | undefined {
    const loc = currentLocation()
    if (!loc.directory) return undefined
    const key = locationKey(loc.server, loc.directory)
    const cached = activeByLocation.get(key)
    if (cached === undefined) probeLocation(loc.server, loc.directory)
    return cached
  }

  function openPendingAsk(): void {
    if (activeAskId && asksById.has(activeAskId)) {
      Dialog.Open("ask", { id: activeAskId })
    } else {
      showNextAsk()
    }
  }

  ctx.AddCommand({
    id: "open-settings",
    title: I18n.T("command.openSettings"),
    run: () => Layout.OpenSettings("corral"),
  })

  ctx.AddCommand({
    id: "review-approval",
    title: I18n.T("command.reviewApproval"),
    hidden: () => pendingAskCount() === 0,
    run: openPendingAsk,
  })

  // Always-visible titlebar status item -----------------------------------------------------------

  const titlebarItem = ctx.AddTitlebarItem({
    id: "status",
    alwaysInTitlebar: true,
    show: () => {
      const pending = pendingAskCount()
      if (pending > 0) {
        return {
          label: `${pending}`,
          title: I18n.T("titlebar.pending", { count: pending }),
          icon: "shield",
          pressed: Dialog.IsOpen("ask"),
        }
      }
      const active = activeForCurrentLocation()
      if (active === false) {
        return {
          label: I18n.T("titlebar.off"),
          title: I18n.T("titlebar.inactive"),
          icon: "circle-ban-sign",
        }
      }
      return {
        label: I18n.T("title"),
        title: I18n.T("titlebar.open"),
        icon: "shield",
      }
    },
    run: () => {
      if (pendingAskCount() > 0) {
        openPendingAsk()
        return
      }
      Layout.OpenSettings("corral")
    },
  })

  const refreshCurrentLocationStatus = () => {
    const loc = currentLocation()
    if (loc.directory) probeLocation(loc.server, loc.directory)
    titlebarItem.Refresh()
  }

  Sessions.RoutedChanged.Connect(refreshCurrentLocationStatus)
  App.RouteChanged.Connect(refreshCurrentLocationStatus)
  Server.Connected.Connect((connected) => {
    if (!connected) return
    activeByLocation.clear()
    refreshCurrentLocationStatus()
  })
  statusChanged.Connect(() => titlebarItem.Refresh())
  askChanged.Connect(() => titlebarItem.Refresh())
  I18n.Changed.Connect(() => {
    changed.Fire()
    askChanged.Fire()
    titlebarItem.Refresh()
  })

  // Approval modal dialog -------------------------------------------------------------------------

  ctx.AddDialog({
    id: "ask",
    size: "normal",
    onDismiss: () => {
      const entry = activeAskId ? asksById.get(activeAskId) : undefined
      if (entry && !entry.answered) {
        task.spawn(() => answerAsk(entry, "deny"))
      }
    },
    render: (view) => {
      const entry = activeAskId ? asksById.get(activeAskId) : undefined
      if (!entry) return null
      const { ask } = entry
      const copy = askCopy(ask)

      return view.Memo("ask-dialog", `${ask.id}:${entry.busy}:${askChanged.Version()}`, () =>
        ui.col({ w: "full", gap: 16, pb: 16 }, [
          ui.dialogHeader({ title: copy.title, description: copy.description }),
          ui.box({ px: 16 }, [
            ui.text(copy.subject, { mono: true, weight: "semibold", wrap: true, selectable: true }),
          ]),
          ui.row({ px: 16, gap: 8, wrap: true, justify: "end" }, [
            ui.button({
              text: I18n.T("ask.alwaysDeny"),
              variant: "ghost-muted",
              disabled: entry.busy,
              onPress: () => answerAsk(entry, "always_deny"),
            }),
            ui.button({
              text: I18n.T("ask.deny"),
              autofocus: true,
              disabled: entry.busy,
              onPress: () => answerAsk(entry, "deny"),
            }),
            ui.button({
              text: I18n.T("ask.once"),
              disabled: entry.busy,
              onPress: () => answerAsk(entry, "allow_once"),
            }),
            ui.button({
              text: I18n.T("ask.session"),
              disabled: entry.busy,
              onPress: () => answerAsk(entry, "allow_session"),
            }),
            ui.button({
              text: I18n.T("ask.project"),
              disabled: entry.busy,
              onPress: () => answerAsk(entry, "allow_project"),
            }),
            ui.button({
              text: I18n.T("ask.alwaysAllow"),
              variant: "contrast",
              disabled: entry.busy,
              onPress: () => answerAsk(entry, "always_allow"),
            }),
          ]),
        ]),
      )
    },
  })

  // Credential secret dialog (write-only to macOS Keychain) ---------------------------------------

  ctx.AddDialog({
    id: "credential-secret",
    size: "normal",
    onDismiss: () => {
      secretDialogName = null
      secretTokenEditor.SetText("")
    },
    render: (view) => {
      const name = secretDialogName
      if (!name) return null
      const submit = async () => {
        const value = secretTokenEditor.Text().trim()
        if (!value || secretDialogBusy) return
        if (await saveCredentialSecret(name, value)) {
          secretTokenEditor.SetText("")
          secretDialogName = null
          Dialog.Close()
        }
      }
      return view.Memo("secret-dialog", `${name}:${secretDialogBusy}:${secretChanged.Version()}:${secretTokenEditor.Version()}`, () =>
        ui.col({ w: "full", gap: 16, pb: 16 }, [
          ui.dialogHeader({
            title: I18n.T("credentials.tokenDialogTitle", { name }),
            description: I18n.T("credentials.tokenDialogDescription"),
          }),
          ui.box({ px: 16 }, [
            ui.field({
              editor: secretTokenEditor,
              secure: true,
              placeholder: I18n.T("credentials.tokenPlaceholder"),
              label: I18n.T("credentials.tokenLabel"),
              dir: "ltr",
              onSubmit: submit,
            }),
          ]),
          ui.row({ px: 16, gap: 8, justify: "end" }, [
            ui.button({
              text: I18n.T("credentials.cancel"),
              variant: "ghost-muted",
              disabled: secretDialogBusy,
              onPress: () => {
                secretTokenEditor.SetText("")
                secretDialogName = null
                Dialog.Close()
              },
            }),
            ui.button({
              text: I18n.T("credentials.saveToken"),
              variant: "contrast",
              disabled: secretDialogBusy,
              onPress: submit,
            }),
          ]),
        ]),
      )
    },
  })

  // Settings page ---------------------------------------------------------------------------------

  function withReset(control: UiNode, overridden: boolean, label: string, onReset: () => void): UiNode {
    if (!overridden) return control
    return ui.row({ gap: 6, align: "center" }, [
      ui.iconButton({
        icon: "outline-undo",
        size: "small",
        variant: "ghost-muted",
        label,
        help: label,
        onPress: onReset,
      }),
      control,
    ])
  }

  function sourceTags(inConfig?: boolean, inGlobal?: boolean, inProject?: boolean): string | undefined {
    const tags: string[] = []
    if (inConfig) tags.push(I18n.T("host.fromConfig"))
    if (inGlobal) tags.push(I18n.T("host.fromGlobal"))
    if (inProject) tags.push(I18n.T("host.fromProject"))
    return tags.length ? tags.join(" · ") : undefined
  }

  function renderHostList(kind: "allow" | "deny"): UiNode {
    const current = policy
    const names = (current && current.merged[kind]) || []
    const editor = kind === "allow" ? allowHostEditor : denyHostEditor

    const submit = async () => {
      const name = editor.Text().trim()
      if (name && (await addHost(kind, name))) {
        editor.SetText("")
      }
    }

    const removable = (name: string) => {
      if (!current) return false
      return isProject()
        ? Boolean(current.projectOverrides && current.projectOverrides[kind] && current.projectOverrides[kind].includes(name))
        : Boolean(current.overrides && current.overrides[kind] && current.overrides[kind].includes(name))
    }

    const rows: UiNode[] = [
      ui.settingsRow(
        {
          id: `corral.${kind}.add`,
          title: I18n.T("host.add"),
          description: I18n.T(`${kind}.description`),
        },
        ui.row({ gap: 8, align: "center", w: 280 }, [
          ui.field({
            editor,
            placeholder: "*.example.com",
            label: I18n.T("host.add"),
            grow: 1,
            dir: "ltr",
            onSubmit: submit,
          }),
          ui.button({ text: I18n.T("host.addButton"), onPress: submit }),
        ]),
      ),
    ]

    if (names.length === 0) {
      rows.push(ui.settingsRow({ id: `corral.${kind}.none`, title: I18n.T("host.none") }))
    } else {
      for (const name of names) {
        rows.push(
          ui.settingsRow(
            {
              key: `${kind}:${name}`,
              id: `corral.${kind}.${name}`,
              title: name,
              description: sourceTags(
                Boolean(current && current.config[kind] && current.config[kind].includes(name)),
                Boolean(current && current.overrides[kind] && current.overrides[kind].includes(name)),
                Boolean(current && current.projectOverrides && current.projectOverrides[kind] && current.projectOverrides[kind].includes(name)),
              ),
            },
            removable(name)
              ? ui.iconButton({
                  icon: "close",
                  label: I18n.T("host.remove", { host: name }),
                  onPress: () => removeHost(name),
                })
              : undefined,
          ),
        )
      }
    }

    return ui.settingsList({ title: I18n.T(`${kind}.title`) }, rows)
  }

  function renderDirList(access: "read" | "write"): UiNode {
    const current = policy
    const key = access === "read" ? "readDirs" : "writeDirs"
    const dirs = (current && current.merged[key]) || []
    const editor = access === "read" ? readDirEditor : writeDirEditor

    const submit = async () => {
      const dir = editor.Text().trim()
      if (dir && (await addDir(access, dir))) {
        editor.SetText("")
      }
    }

    const removable = (dir: string) => {
      if (!current) return false
      return isProject()
        ? Boolean(current.projectOverrides && current.projectOverrides[key] && current.projectOverrides[key].includes(dir))
        : Boolean(current.overrides && current.overrides[key] && current.overrides[key].includes(dir))
    }

    const rows: UiNode[] = [
      ui.settingsRow(
        {
          id: access === "read" ? "corral.filesystem" : `corral.dirs.${access}.add`,
          title: I18n.T("dirs.add"),
          description: I18n.T(`dirs.${access}Description`),
        },
        ui.row({ gap: 8, align: "center", w: 340 }, [
          ui.field({
            editor,
            placeholder: "~/work/shared",
            label: I18n.T("dirs.add"),
            grow: 1,
            dir: "ltr",
            onSubmit: submit,
          }),
          ui.button({
            text: I18n.T("dirs.browse"),
            variant: "ghost-muted",
            onPress: () => pickDir(access),
          }),
          ui.button({ text: I18n.T("host.addButton"), onPress: submit }),
        ]),
      ),
    ]

    if (dirs.length === 0) {
      rows.push(ui.settingsRow({ id: `corral.dirs.${access}.none`, title: I18n.T("host.none") }))
    } else {
      for (const dir of dirs) {
        rows.push(
          ui.settingsRow(
            {
              key: `${access}:${dir}`,
              id: `corral.dirs.${access}.${dir}`,
              title: dir,
              description: sourceTags(
                Boolean(current && current.config[key] && current.config[key].includes(dir)),
                Boolean(current && current.overrides[key] && current.overrides[key].includes(dir)),
                Boolean(current && current.projectOverrides && current.projectOverrides[key] && current.projectOverrides[key].includes(dir)),
              ),
            },
            removable(dir)
              ? ui.iconButton({
                  icon: "close",
                  label: I18n.T("host.remove", { host: dir }),
                  onPress: () => removeDir(dir),
                })
              : undefined,
          ),
        )
      }
    }

    return ui.settingsList({ title: I18n.T(`dirs.${access}Title`) }, rows)
  }

  function renderBuiltinToolsView(): UiNode {
    const current = policy
    const defaults: Record<(typeof BUILTIN_TOOLS)[number], ToolMode> = { execute: "ask", websearch: "allow" }
    const rows: UiNode[] = BUILTIN_TOOLS.map((key) => {
      const globalMode = (current && (current.overrides[key] || current.config[key])) || defaults[key]
      const projectOverride = current?.projectOverrides?.[key]
      const globalOverride = current?.overrides?.[key]
      const effectiveMode = isProject() ? projectOverride || globalMode : globalMode
      const overridden = isProject() ? projectOverride !== undefined : globalOverride !== undefined
      const fallbackMode = isProject() ? globalMode : current?.config[key] || defaults[key]
      const resetLabel = isProject()
        ? I18n.T("scope.resetToGlobal", { value: I18n.T(`tools.mode.${fallbackMode}`) })
        : I18n.T("scope.resetToDefault", { value: I18n.T(`tools.mode.${fallbackMode}`) })
      return ui.settingsRow(
        {
          key: `builtin:${key}`,
          id: `corral.builtin.${key}`,
          title: I18n.T(`builtin.${key}.title`),
          description: I18n.T(`builtin.${key}.description`),
        },
        withReset(
          ui.select({
            key: `select:builtin:${key}`,
            label: I18n.T(`builtin.${key}.title`),
            options: TOOL_MODES.map((m) => ({ value: m, label: I18n.T(`tools.mode.${m}`) })),
            value: effectiveMode,
            onChange: (event) => {
              if (!event.value) return
              const next = event.value === fallbackMode ? null : event.value
              void update({ [key]: next })
            },
          }),
          overridden,
          resetLabel,
          () => void update({ [key]: null }),
        ),
      )
    })
    return ui.settingsList({ title: I18n.T("builtin.title") }, rows)
  }

  function renderMcpView(): UiNode {
    const current = policy
    const known = new Map<string, { type?: string; url?: string }>()
    for (const server of (current && current.mcpServers) || []) known.set(server.name, server)
    const names = new Set<string>(known.keys())
    if (current) {
      for (const source of [current.config.mcp, current.overrides.mcp, current.projectOverrides && current.projectOverrides.mcp]) {
        for (const k of Object.keys(source || {})) names.add(k)
      }
    }

    const globalModeOf = (name: string): McpMode =>
      (current && ((current.overrides.mcp && current.overrides.mcp[name]) || (current.config.mcp && current.config.mcp[name]))) || "sandbox"

    const addCustom = async () => {
      const name = customMcpEditor.Text().trim()
      if (!name) return
      if (await setMcp(name, customMcpMode)) customMcpEditor.SetText("")
    }

    const rows: UiNode[] = [
      ui.settingsRow(
        {
          id: "corral.mcp",
          title: I18n.T("mcp.addTitle"),
          description: I18n.T("mcp.addDescription"),
        },
        ui.row({ gap: 8, align: "center", w: 340 }, [
          ui.field({
            editor: customMcpEditor,
            placeholder: "github, my-mcp…",
            label: I18n.T("mcp.addTitle"),
            grow: 1,
            dir: "ltr",
            onSubmit: addCustom,
          }),
          ui.select({
            key: "select:mcp:addMode",
            label: I18n.T("tools.modeLabel"),
            options: MCP_MODES.map((m) => ({ value: m, label: I18n.T(`mcp.mode.${m}`) })),
            value: customMcpMode,
            onChange: (event) => {
              if (event.value) {
                customMcpMode = event.value as McpMode
                changed.Fire()
              }
            },
          }),
          ui.button({ text: I18n.T("host.addButton"), onPress: addCustom }),
        ]),
      ),
    ]

    if (names.size === 0) {
      rows.push(ui.settingsRow({ id: "corral.mcp.none", title: I18n.T("host.none") }))
    } else {
      for (const name of [...names].sort()) {
        const server = known.get(name)
        const parts: string[] = []
        if (server) parts.push(server.type === "remote" && server.url ? `${I18n.T("mcp.remote")} ${server.url}` : I18n.T(`mcp.${server.type}`))
        else parts.push(I18n.T("mcp.notSeen"))
        const tags = sourceTags(
          Boolean(current && current.config.mcp && current.config.mcp[name]),
          Boolean(current && current.overrides.mcp && current.overrides.mcp[name]),
          Boolean(current && current.projectOverrides && current.projectOverrides.mcp && current.projectOverrides.mcp[name]),
        )
        if (tags) parts.push(tags)
        const globalMode = globalModeOf(name)
        const projectOverride = current?.projectOverrides?.mcp?.[name]
        const globalOverride = current?.overrides?.mcp?.[name]
        const effectiveMode = isProject() ? projectOverride || globalMode : globalMode
        const overridden = isProject() ? projectOverride !== undefined : globalOverride !== undefined
        const fallbackMode = isProject() ? globalMode : current?.config.mcp?.[name] || "sandbox"
        const resetLabel = isProject()
          ? I18n.T("scope.resetToGlobal", { value: I18n.T(`mcp.mode.${fallbackMode}`) })
          : I18n.T("scope.resetToDefault", { value: I18n.T(`mcp.mode.${fallbackMode}`) })
        rows.push(
          ui.settingsRow(
            { key: `mcp:${name}`, id: `corral.mcp.${name}`, title: name, description: parts.join(" · ") },
            withReset(
              ui.select({
                key: `select:mcp:${name}`,
                label: name,
                options: MCP_MODES.map((m) => ({ value: m, label: I18n.T(`mcp.mode.${m}`) })),
                value: effectiveMode,
                onChange: (event) => {
                  if (!event.value) return
                  const next = event.value === fallbackMode ? null : (event.value as McpMode)
                  void setMcp(name, next)
                },
              }),
              overridden,
              resetLabel,
              () => void setMcp(name, null),
            ),
          ),
        )
      }
    }

    return ui.settingsList({ title: I18n.T("mcp.title") }, rows)
  }

  function renderToolsView(): UiNode {
    const current = policy
    const presets = (current && current.toolPresets) || []
    const presetMap = new Map(presets.map((p) => [p.name, p]))

    const nameSet = new Set<string>()
    if (current) {
      for (const k of Object.keys(current.config.tools || {})) nameSet.add(k)
      for (const k of Object.keys(current.overrides.tools || {})) nameSet.add(k)
      for (const k of Object.keys((current.projectOverrides && current.projectOverrides.tools) || {})) nameSet.add(k)
    }
    const configuredNames = [...nameSet].sort()
    const availablePresets = presets.filter((preset) => !nameSet.has(preset.name))

    const globalModeOf = (name: string): ToolMode | undefined =>
      current?.overrides.tools?.[name] || current?.config.tools?.[name]

    const addCustom = async () => {
      const name = customToolEditor.Text().trim()
      if (!name) return
      if (await setTool(name, customToolMode)) {
        customToolEditor.SetText("")
      }
    }

    const rows: UiNode[] = [
      ui.settingsRow(
        {
          id: "corral.tools",
          title: I18n.T("tools.addTitle"),
          description: I18n.T("tools.addDescription"),
        },
        ui.row({ gap: 8, align: "center", w: 340 }, [
          ui.field({
            editor: customToolEditor,
            placeholder: "aws, glab, stripe…",
            label: I18n.T("tools.addTitle"),
            grow: 1,
            dir: "ltr",
            onSubmit: addCustom,
          }),
          ui.select({
            key: "select:tools:addMode",
            label: I18n.T("tools.modeLabel"),
            options: TOOL_MODES.map((m) => ({ value: m, label: I18n.T(`tools.mode.${m}`) })),
            value: customToolMode,
            onChange: (event) => {
              if (event.value) {
                customToolMode = event.value as ToolMode
                changed.Fire()
              }
            },
          }),
          ui.button({ text: I18n.T("host.addButton"), onPress: addCustom }),
        ]),
      ),
    ]

    if (availablePresets.length > 0) {
      rows.push(
        ui.settingsRow(
          {
            id: "corral.tools.presets",
            title: I18n.T("tools.quickAddTitle"),
            description: I18n.T("tools.quickAddDescription"),
          },
          ui.row(
            { gap: 6, wrap: true, justify: "end" },
            availablePresets.map((preset) =>
              ui.button({
                key: `preset:${preset.name}`,
                text: `+ ${preset.name}`,
                size: "small",
                variant: "ghost-muted",
                onPress: () => setTool(preset.name, customToolMode),
              }),
            ),
          ),
        ),
      )
    }

    if (configuredNames.length === 0) {
      rows.push(ui.settingsRow({ id: "corral.tools.none", title: I18n.T("host.none") }))
    } else {
      for (const name of configuredNames) {
        const preset = presetMap.get(name)
        const parts: string[] = []
        if (preset) parts.push(preset.description)
        const tags = sourceTags(
          Boolean(current && current.config.tools && current.config.tools[name]),
          Boolean(current && current.overrides.tools && current.overrides.tools[name]),
          Boolean(current && current.projectOverrides && current.projectOverrides.tools && current.projectOverrides.tools[name]),
        )
        if (tags) parts.push(tags)
        const title = preset && !preset.installed ? `${name} · ${I18n.T("tools.notInstalled")}` : name
        const globalMode = globalModeOf(name)
        const projectOverride = current?.projectOverrides?.tools?.[name]
        const globalOverride = current?.overrides?.tools?.[name]
        const effectiveValue = isProject() ? projectOverride || globalMode || DEFAULT_VALUE : globalMode || DEFAULT_VALUE
        const overridden = isProject() ? projectOverride !== undefined : globalOverride !== undefined
        const fallbackMode = isProject() ? globalMode : current?.config.tools?.[name]
        const fallbackLabel = fallbackMode ? I18n.T(`tools.mode.${fallbackMode}`) : I18n.T("tools.mode.default")
        const resetLabel = isProject()
          ? I18n.T("scope.resetToGlobal", { value: fallbackLabel })
          : I18n.T("scope.resetToDefault", { value: fallbackLabel })
        const options: UiSelectOption[] = [
          ...(effectiveValue === DEFAULT_VALUE ? [{ value: DEFAULT_VALUE, label: I18n.T("tools.mode.default") }] : []),
          ...TOOL_MODES.map((m) => ({ value: m, label: I18n.T(`tools.mode.${m}`) })),
        ]
        rows.push(
          ui.settingsRow(
            {
              key: `tool:${name}`,
              id: `corral.tools.${name}`,
              title,
              description: parts.length ? parts.join(" · ") : undefined,
            },
            withReset(
              ui.select({
                key: `select:tool:${name}`,
                label: name,
                options,
                value: effectiveValue,
                onChange: (event) => {
                  if (!event.value) return
                  const mode = event.value === DEFAULT_VALUE ? null : (event.value as ToolMode)
                  void setTool(name, mode === fallbackMode ? null : mode)
                },
              }),
              overridden,
              resetLabel,
              () => void setTool(name, null),
            ),
          ),
        )
      }
    }

    return ui.settingsList({ title: I18n.T("tools.title") }, rows)
  }

  function renderCredentialsView(): UiNode {
    const current = policy
    const presets = (current && current.credentialPresets) || []
    const presetMap = new Map<string, CredentialPresetInfo>()
    for (const p of presets) presetMap.set(p.name, p)
    const keychainMap = (current && current.credentialKeychain) || {}
    const configCreds = (current && current.config.credentials) || {}
    const globalCreds = (current && current.overrides.credentials) || {}
    const projectCreds = (current && current.projectOverrides && current.projectOverrides.credentials) || {}
    const mergedCreds = (current && current.merged.credentials) || {}

    const submitCustom = async () => {
      const name = customCredNameEditor.Text().trim().toLowerCase()
      const upstream = customCredUpstreamEditor.Text().trim()
      const envVar = customCredEnvEditor.Text().trim()
      const header = customCredHeaderEditor.Text().trim() || "Authorization"
      if (!name || !upstream || !envVar) return
      const ok = await setCredential(name, {
        mode: customCredMode,
        source: { type: "keychain" },
        upstream,
        envVar,
        header,
      })
      if (ok) {
        customCredNameEditor.SetText("")
        customCredUpstreamEditor.SetText("")
        customCredEnvEditor.SetText("")
        customCredHeaderEditor.SetText("Authorization")
      }
    }

    const configuredNames = Object.keys(mergedCreds).sort()
    const availablePresets = presets.filter((p) => !mergedCreds[p.name])

    const rows: UiNode[] = []
    if (availablePresets.length > 0) {
      rows.push(
        ui.settingsRow(
          {
            id: "corral.credentials",
            title: I18n.T("credentials.quickAddTitle"),
            description: I18n.T("credentials.quickAddDescription"),
          },
          ui.row(
            { gap: 6, wrap: true, justify: "end" },
            availablePresets.map((preset) =>
              ui.button({
                key: `preset:cred:${preset.name}`,
                text: `+ ${preset.label}`,
                size: "small",
                onPress: () => {
                  const source: CredentialSource = preset.captureAvailable && preset.captureCommand
                    ? { type: "command", command: preset.captureCommand }
                    : { type: "keychain" }
                  void setCredential(preset.name, { mode: "read", source })
                },
              }),
            ),
          ),
        ),
      )
    }

    if (configuredNames.length === 0) {
      rows.push(ui.settingsRow({ id: availablePresets.length === 0 ? "corral.credentials" : "corral.credentials.none", title: I18n.T("host.none") }))
    } else {
      for (const name of configuredNames) {
        const preset = presetMap.get(name)
        const cfg = configCreds[name]
        const glob = globalCreds[name]
        const proj = projectCreds[name]
        const merged = mergedCreds[name]!
        const globalMode = (glob && glob.mode) || (cfg && cfg.mode) || "off"
        const effectiveMode = isProject() ? (proj && proj.mode) || globalMode : globalMode
        const overridden = isProject() ? proj !== undefined : glob !== undefined
        const fallbackMode = isProject() ? globalMode : (cfg && cfg.mode) || "off"
        const resetLabel = isProject()
          ? I18n.T("scope.resetToGlobal", { value: I18n.T(`credentials.mode.${fallbackMode}`) })
          : I18n.T("scope.resetToDefault", { value: I18n.T(`credentials.mode.${fallbackMode}`) })

        const effectiveSource = merged.source || (preset && preset.captureAvailable && preset.captureCommand ? { type: "command", command: preset.captureCommand } as CredentialSource : { type: "keychain" } as CredentialSource)
        const stored = Boolean(keychainMap[name])
        const sourceBadge: { text: string; variant: UiBadgeProps["variant"] } =
          effectiveSource.type === "command"
            ? { text: I18n.T("credentials.source.command", { cmd: effectiveSource.command.join(" ") }), variant: "success" }
            : effectiveSource.type === "op"
              ? { text: I18n.T("credentials.source.op"), variant: "subtle" }
              : effectiveSource.type === "env"
                ? { text: I18n.T("credentials.source.env", { name: effectiveSource.name }), variant: "subtle" }
                : stored
                  ? { text: I18n.T("credentials.source.keychainOk"), variant: "success" }
                  : { text: I18n.T("credentials.source.keychainMissing"), variant: "warning" }

        const descParts: string[] = []
        const upstream = merged.upstream || (preset && preset.upstream)
        const envVar = merged.envVar || (preset && preset.envVar)
        if (upstream) descParts.push(upstream)
        if (envVar) descParts.push(`$${envVar}`)
        const tags = sourceTags(Boolean(cfg), Boolean(glob), Boolean(proj))
        if (tags) descParts.push(tags)

        const controls: UiNode[] = [
          ui.badge({ text: sourceBadge.text, variant: sourceBadge.variant }),
        ]
        if (effectiveSource.type === "keychain") {
          controls.push(
            ui.button({
              text: I18n.T(stored ? "credentials.updateToken" : "credentials.setToken"),
              size: "small",
              onPress: () => openSecretDialog(name),
            }),
          )
          if (stored) {
            controls.push(
              ui.iconButton({
                icon: "trash",
                size: "small",
                variant: "ghost-muted",
                label: I18n.T("credentials.removeToken", { name }),
                onPress: () => void removeCredentialSecret(name),
              }),
            )
          }
        }
        controls.push(
          withReset(
            ui.select({
              key: `select:cred:${name}`,
              label: name,
              options: CREDENTIAL_MODES.map((m) => ({ value: m, label: I18n.T(`credentials.mode.${m}`) })),
              value: effectiveMode,
              onChange: (event) => {
                if (!event.value) return
                const mode = event.value as CredentialMode
                const base = isProject() ? proj || {} : glob || {}
                if (mode === fallbackMode && Object.keys(base).filter((k) => k !== "mode").length === 0) {
                  void setCredential(name, null)
                } else {
                  void setCredential(name, { ...base, mode })
                }
              },
            }),
            overridden,
            resetLabel,
            () => void setCredential(name, null),
          ),
        )

        rows.push(
          ui.settingsRow(
            {
              key: `cred:${name}`,
              id: `corral.credentials.${name}`,
              title: preset ? `${preset.label} (${name})` : name,
              description: descParts.join(" · "),
            },
            ui.row({ gap: 8, align: "center", wrap: true, justify: "end" }, controls),
          ),
        )
      }
    }

    const customSection = ui.settingsList({ title: I18n.T("credentials.customTitle") }, [
      ui.settingsRow(
        {
          id: "corral.credentials.custom",
          title: I18n.T("credentials.addTitle"),
          description: I18n.T("credentials.addDescription"),
        },
        ui.col({ gap: 8, w: 380 }, [
          ui.row({ gap: 8 }, [
            ui.field({
              editor: customCredNameEditor,
              placeholder: "myapi",
              label: I18n.T("credentials.fieldName"),
              grow: 1,
              dir: "ltr",
            }),
            ui.field({
              editor: customCredEnvEditor,
              placeholder: "MYAPI_TOKEN",
              label: I18n.T("credentials.fieldEnvVar"),
              grow: 1,
              dir: "ltr",
            }),
          ]),
          ui.row({ gap: 8 }, [
            ui.field({
              editor: customCredUpstreamEditor,
              placeholder: "https://api.example.com",
              label: I18n.T("credentials.fieldUpstream"),
              grow: 1,
              dir: "ltr",
            }),
            ui.field({
              editor: customCredHeaderEditor,
              placeholder: "Authorization",
              label: I18n.T("credentials.fieldHeader"),
              w: 130,
              dir: "ltr",
            }),
          ]),
          ui.row({ gap: 8, justify: "end", align: "center" }, [
            ui.select({
              key: "select:cred:custom-mode",
              label: I18n.T("tools.modeLabel"),
              options: CREDENTIAL_MODES.filter((m) => m !== "off").map((m) => ({
                value: m,
                label: I18n.T(`credentials.mode.${m}`),
              })),
              value: customCredMode,
              onChange: (event) => {
                if (event.value) {
                  customCredMode = event.value as CredentialMode
                  changed.Fire()
                }
              },
            }),
            ui.button({ text: I18n.T("host.addButton"), onPress: submitCustom }),
          ]),
        ]),
      ),
    ])

    return ui.col({ w: "full", gap: 16 }, [
      ui.settingsList({ title: I18n.T("credentials.title") }, rows),
      customSection,
    ])
  }

  function renderLogActions(entry: LogEntry): UiNode | undefined {
    const isCmd = entry.kind === "command"
    const isTool = entry.kind === "tool"
    if (isTool) {
      const tool = entry.command === "execute" || entry.command === "websearch" ? entry.command : undefined
      if (tool) {
        return ui.row({ gap: 8 }, [
          ui.button({ text: I18n.T("log.allow"), size: "small", onPress: () => update({ [tool]: "allow" }) }),
          ui.button({ text: I18n.T("log.deny"), size: "small", onPress: () => update({ [tool]: "deny" }) }),
        ])
      }
      return undefined
    }
    if (!isCmd && entry.host && isConcreteHost(entry.host)) {
      const targetHost = entry.host
      return ui.row({ gap: 8 }, [
        ui.button({ text: I18n.T("log.allow"), size: "small", onPress: () => addHost("allow", targetHost) }),
        ui.button({ text: I18n.T("log.deny"), size: "small", onPress: () => addHost("deny", targetHost) }),
      ])
    }
    if (isCmd && entry.command) {
      const targetCmd = entry.command
      return ui.row({ gap: 8 }, [
        ui.button({ text: I18n.T("log.allow"), size: "small", onPress: () => setTool(targetCmd, "allow") }),
        ui.button({ text: I18n.T("log.deny"), size: "small", onPress: () => setTool(targetCmd, "deny") }),
      ])
    }
    return undefined
  }

  function renderLogsView(): UiNode {
    interface LogRow {
      id: string
      entry: LogEntry
      ms: number
      time: string
      kind: string
      target: string
      decision: string
      project: string
    }

    const mapped: LogRow[] = log
      .filter((entry) => {
        const kind = entry.kind || "network"
        return logFilter === "all" || kind === logFilter
      })
      .map((entry, index) => {
        const kind = entry.kind || "network"
        const target =
          kind === "endpoint"
            ? `${entry.method || ""} ${entry.route || ""}${entry.path || ""}`.trim()
            : kind === "command" || kind === "tool"
              ? formatCommand(entry.command, entry.args)
              : `${entry.host}:${entry.port}`
        const ms = Date.parse(entry.time)
        const time = Number.isFinite(ms) ? I18n.Date(ms, "dateTime") : entry.time
        return {
          id: `${index}:${entry.time}:${target}`,
          entry,
          ms: Number.isFinite(ms) ? ms : 0,
          time,
          kind: I18n.T(`log.kind.${kind}`),
          target,
          decision: entry.decision,
          project: basename(entry.root),
        }
      })

    const dir = logSortDir === "asc" ? 1 : -1
    mapped.sort((a, b) => {
      if (logSortKey === "time") return (a.ms - b.ms) * dir
      return a[logSortKey].localeCompare(b[logSortKey]) * dir
    })

    const activeRow = selectedLogKey ? mapped.find((row) => row.id === selectedLogKey) : undefined

    const sections: UiNode[] = [
      ui.settingsList({ title: I18n.T("log.title") }, [
        ui.settingsRow(
          {
            id: "corral.logs",
            title: I18n.T("log.filterTitle"),
            description: I18n.T("log.filterDescription"),
          },
          ui.select({
            key: "select:logs:filter",
            label: I18n.T("log.filterTitle"),
            options: [
              { value: "all", label: I18n.T("log.filterAll") },
              { value: "network", label: I18n.T("log.filterNetwork") },
              { value: "command", label: I18n.T("log.filterCommand") },
              { value: "tool", label: I18n.T("log.filterTool") },
              { value: "endpoint", label: I18n.T("log.filterEndpoint") },
            ],
            value: logFilter,
            onChange: (event) => {
              if (event.value) {
                logFilter = event.value as LogFilter
                selectedLogKey = undefined
                changed.Fire()
              }
            },
          }),
        ),
        ...(activeRow
          ? [
              ui.settingsRow(
                {
                  id: "corral.logs.selected",
                  title: activeRow.target,
                  description: `${activeRow.time} · ${activeRow.project}`,
                },
                ui.row({ gap: 8, align: "center" }, [
                  ui.badge({ text: activeRow.decision, variant: decisionBadgeVariant(activeRow.decision) }),
                  renderLogActions(activeRow.entry),
                ]),
              ),
            ]
          : []),
      ]),
    ]

    if (mapped.length === 0) {
      sections.push(ui.settingsList({}, [ui.settingsRow({ id: "corral.logs.none", title: I18n.T("log.none") })]))
    } else {
      sections.push(
        ui.table({
          key: "table:logs",
          w: "full",
          columns: [
            { key: "time", title: I18n.T("log.col.time"), width: 150, sortable: true },
            { key: "kind", title: I18n.T("log.col.kind"), width: 88, sortable: true },
            { key: "target", title: I18n.T("log.col.target"), width: "full", minW: 160, mono: true, sortable: true },
            { key: "decision", title: I18n.T("log.col.decision"), width: 120, sortable: true },
            { key: "project", title: I18n.T("log.col.project"), width: 120, sortable: true },
          ],
          rows: mapped.map((row) => ({
            id: row.id,
            time: row.time,
            kind: row.kind,
            target: row.target,
            decision: row.decision,
            project: row.project,
          })),
          rowKey: "id",
          sortKey: logSortKey,
          sortDir: logSortDir,
          selectedKey: selectedLogKey,
          stickyHeader: true,
          striped: true,
          compact: true,
          onSort: (event) => {
            if (!event.key) return
            const nextKey = event.key as LogSortKey
            const nextDir: SortDir =
              event.dir === "asc" || event.dir === "desc"
                ? event.dir
                : logSortKey === nextKey && logSortDir === "desc"
                  ? "asc"
                  : "desc"
            logSortKey = nextKey
            logSortDir = nextDir
            changed.Fire()
          },
          onRowPress: (event) => {
            if (!event.key) return
            selectedLogKey = selectedLogKey === event.key ? undefined : event.key
            changed.Fire()
          },
        }),
      )
      if (!activeRow) {
        sections.push(ui.text(I18n.T("log.rowHint"), { size: 12, color: "text-weak" }))
      }
    }

    return ui.col({ w: "full", gap: 12 }, sections)
  }

  const tabItems: Array<{ id: TabId; label: string; icon: IconName }> = [
    { id: "network", label: "tab.network", icon: "globe" },
    { id: "filesystem", label: "tab.filesystem", icon: "folder" },
    { id: "tools", label: "tab.tools", icon: "terminal" },
    { id: "credentials", label: "tab.credentials", icon: "lock" },
    { id: "logs", label: "tab.logs", icon: "bullet-list" },
  ]

  ctx.AddSettingsPage({
    id: "corral",
    title: I18n.T("title"),
    description: I18n.T("description"),
    icon: "shield",
    entries: [
      { id: "corral.scope", title: I18n.T("title"), description: I18n.T("description"), keywords: "network sandbox firewall hosts directories tools" },
      { id: "corral.preset", title: I18n.T("preset.title") },
      { id: "corral.unknown", title: I18n.T("unknown.title") },
      { id: "corral.localhost", title: I18n.T("localhost.title") },
      { id: "corral.filesystem", title: I18n.T("tab.filesystem"), keywords: "directories paths read write" },
      { id: "corral.tools", title: I18n.T("tab.tools"), keywords: "cli tools aws glab gh kubectl terraform mcp execute websearch code mode" },
      { id: "corral.credentials", title: I18n.T("tab.credentials"), keywords: "credentials proxy tokens keychain github gitlab api" },
      { id: "corral.logs", title: I18n.T("tab.logs"), keywords: "access log decisions history" },
    ],
    renderActions: (view) =>
      view.Memo("actions", I18n.Locale().id, () =>
        ui.button({
          text: I18n.T("refresh"),
          icon: "refresh",
          onPress: () => refresh(),
        }),
      ),
    render: (view, props) => {
      if (props.target && props.target !== lastTarget) {
        lastTarget = props.target
        const nextTab = targetTab(props.target)
        if (nextTab) tab = nextTab
      }
      if (!selectedInitialized) {
        selectedInitialized = true
        const routed = Sessions.Routed()
        const initialRoot = (routed && routed.directory) || availableRoots()[0]
        if (initialRoot) selected = initialRoot
      }
      if (!loadedOnce) {
        loadedOnce = true
        task.spawn(() => refresh(selectedRoot()))
      }

      const memoVersion = [
        changed.Version(),
        tab,
        selected,
        logSortKey,
        logSortDir,
        selectedLogKey || "",
        effectivePathsOpen ? "1" : "0",
        I18n.Locale().id,
        allowHostEditor.Version(),
        denyHostEditor.Version(),
        readDirEditor.Version(),
        writeDirEditor.Version(),
        customToolEditor.Version(),
        customMcpEditor.Version(),
        customCredNameEditor.Version(),
        customCredUpstreamEditor.Version(),
        customCredEnvEditor.Version(),
        customCredHeaderEditor.Version(),
      ].join(":")

      return view.Memo("settings", memoVersion, () => {
        const sections: UiNode[] = [
          ui.row(
            {
              key: "corral:tabs",
              w: "full",
              pad: 3,
              gap: 3,
              radius: 8,
              fill: "surface-1",
              border: "border-weak",
            },
            tabItems.map((item) => {
              const active = tab === item.id
              const badge = item.id === "logs" && log.length > 0 ? String(log.length) : undefined
              return ui.box(
                {
                  key: `corral:tab:${item.id}`,
                  grow: 1,
                  shrink: true,
                  h: 30,
                  px: 10,
                  radius: 6,
                  align: "center",
                  justify: "center",
                  role: "tab",
                  label: I18n.T(item.label),
                  focusable: true,
                  cursor: "pointer",
                  fill: active ? "bg-base" : undefined,
                  border: active ? "border-weak" : undefined,
                  hover: active ? undefined : "surface-hover",
                  press: "surface-press",
                  onPress: () => {
                    if (tab !== item.id) {
                      tab = item.id
                      changed.Fire()
                    }
                  },
                },
                [
                  ui.row({ gap: 6, align: "center", justify: "center" }, [
                    ui.icon(item.icon, {
                      size: 14,
                      color: active ? "icon-strong" : "icon-weak",
                    }),
                    ui.text(I18n.T(item.label), {
                      size: 13,
                      weight: active ? "medium" : "regular",
                      color: active ? "text-strong" : "text-weak",
                    }),
                    ...(badge ? [ui.badge({ text: badge, variant: "subtle" })] : []),
                  ]),
                ],
              )
            }),
          ),
        ]

        if (error) {
          sections.push(
            ui.box({ pad: 12, radius: 6, fill: "status-danger-bg" }, [
              ui.text(error, { color: "status-danger-strong", wrap: true }),
            ]),
          )
        }

        if (tab !== "logs") {
          const root = selectedRoot()
          sections.push(
            ui.row({ gap: 8, align: "center", wrap: true }, [
              ui.text(I18n.T("scope.applyingFor"), { color: "text-weak" }),
              ui.select({
                key: "select:scope",
                label: I18n.T("scope.title"),
                options: [
                  { value: "global", label: I18n.T("scope.global") },
                  ...availableRoots().map((dir) => ({ value: dir, label: I18n.T("scope.project", { project: basename(dir) }) })),
                ],
                value: selected,
                onChange: (event) => {
                  if (!event.value) return
                  selected = event.value
                  changed.Fire()
                  task.spawn(() => refresh(selected === "global" ? undefined : selected))
                },
              }),
              ...(isProject() && root ? [ui.text(root, { size: 12, color: "text-weaker", mono: true, dir: "ltr" })] : []),
            ]),
          )
        }

        if (policy) {
          const current = policy
          const globalPreset = current.overrides.preset || current.config.preset || "developer"
          const globalUnknown = current.overrides.unknown || current.config.unknown || "allow"
          const globalLocalhost =
            current.overrides.localhost !== undefined
              ? current.overrides.localhost
              : current.config.localhost !== undefined
                ? current.config.localhost
                : true

          const presetProject = current.projectOverrides?.preset
          const presetEffective = isProject() ? presetProject || globalPreset : globalPreset
          const presetOverridden = isProject() ? presetProject !== undefined : current.overrides.preset !== undefined
          const presetFallback = isProject() ? globalPreset : current.config.preset || "developer"

          const unknownProject = current.projectOverrides?.unknown
          const unknownEffective = isProject() ? unknownProject || globalUnknown : globalUnknown
          const unknownOverridden = isProject() ? unknownProject !== undefined : current.overrides.unknown !== undefined
          const unknownFallback = isProject() ? globalUnknown : current.config.unknown || "allow"

          const localhostProject = current.projectOverrides?.localhost
          const localhostEffective = isProject() && localhostProject !== undefined ? localhostProject : globalLocalhost
          const localhostOverridden = isProject() ? localhostProject !== undefined : current.overrides.localhost !== undefined
          const localhostFallback = isProject() ? globalLocalhost : current.config.localhost !== undefined ? current.config.localhost : true

          if (tab === "network") {
            sections.push(
              ui.settingsList({ title: I18n.T("network.title") }, [
                ui.settingsRow(
                  {
                    id: "corral.preset",
                    title: I18n.T("preset.title"),
                    description: I18n.T("preset.description"),
                  },
                  withReset(
                    ui.select({
                      key: "select:network:preset",
                      label: I18n.T("preset.title"),
                      options: PRESETS.map((value) => ({ value, label: value })),
                      value: presetEffective,
                      onChange: (event) => {
                        if (!event.value) return
                        void update({ preset: event.value === presetFallback ? null : event.value })
                      },
                    }),
                    presetOverridden,
                    isProject()
                      ? I18n.T("scope.resetToGlobal", { value: presetFallback })
                      : I18n.T("scope.resetToDefault", { value: presetFallback }),
                    () => void update({ preset: null }),
                  ),
                ),
                ui.settingsRow(
                  {
                    id: "corral.unknown",
                    title: I18n.T("unknown.title"),
                    description: I18n.T("unknown.description"),
                  },
                  withReset(
                    ui.select({
                      key: "select:network:unknown",
                      label: I18n.T("unknown.title"),
                      options: UNKNOWN.map((value) => ({ value, label: I18n.T(`unknown.${value}`) })),
                      value: unknownEffective,
                      onChange: (event) => {
                        if (!event.value) return
                        void update({ unknown: event.value === unknownFallback ? null : event.value })
                      },
                    }),
                    unknownOverridden,
                    isProject()
                      ? I18n.T("scope.resetToGlobal", { value: I18n.T(`unknown.${unknownFallback}`) })
                      : I18n.T("scope.resetToDefault", { value: I18n.T(`unknown.${unknownFallback}`) }),
                    () => void update({ unknown: null }),
                  ),
                ),
                ui.settingsRow(
                  {
                    id: "corral.localhost",
                    title: I18n.T("localhost.title"),
                    description: I18n.T("localhost.description"),
                  },
                  withReset(
                    ui.switch({
                      key: "switch:network:localhost",
                      label: I18n.T("localhost.title"),
                      checked: localhostEffective,
                      onChange: (event) => {
                        if (typeof event.checked === "boolean") {
                          void update({ localhost: event.checked === localhostFallback ? null : event.checked })
                        }
                      },
                    }),
                    localhostOverridden,
                    isProject()
                      ? I18n.T("scope.resetToGlobal", { value: I18n.T(localhostFallback ? "localhost.on" : "localhost.off") })
                      : I18n.T("scope.resetToDefault", { value: I18n.T(localhostFallback ? "localhost.on" : "localhost.off") }),
                    () => void update({ localhost: null }),
                  ),
                ),
              ]),
            )
            sections.push(renderHostList("allow"))
            sections.push(renderHostList("deny"))
          } else if (tab === "filesystem") {
            sections.push(renderDirList("read"))
            sections.push(renderDirList("write"))
            const paths = current.sandboxPaths || []
            sections.push(
              ui.collapsible(
                {
                  key: "corral:effective-paths",
                  title: I18n.T("dirs.effectiveTitle"),
                  icon: "shield",
                  badge: String(paths.length),
                  open: effectivePathsOpen,
                  onToggle: (event) => {
                    if (typeof event.open === "boolean") {
                      effectivePathsOpen = event.open
                      changed.Fire()
                    }
                  },
                },
                [
                  ui.settingsList(
                    {},
                    paths.map((entry, idx) =>
                      ui.settingsRow(
                        {
                          key: `path:${idx}:${entry.path}`,
                          id: `corral.path.${idx}`,
                          title: entry.path,
                          description: entry.reason,
                        },
                        ui.badge({
                          text: I18n.T(`dirs.access.${entry.access}`),
                          ...accessBadgeProps(entry.access),
                        }),
                      ),
                    ),
                  ),
                ],
              ),
            )
          } else if (tab === "tools") {
            sections.push(renderBuiltinToolsView())
            sections.push(renderMcpView())
            sections.push(renderToolsView())
          } else if (tab === "credentials") {
            sections.push(renderCredentialsView())
          } else if (tab === "logs") {
            sections.push(renderLogsView())
          }
        }

        return ui.col({ w: "full", gap: 16 }, sections)
      })
    },
  })
})
