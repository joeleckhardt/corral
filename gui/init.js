"use strict"

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { isConcreteHost, basename, formatCommand } = require("./util")

const PRESETS = ["none", "minimal", "developer", "claude-code", "codex", "opencode", "enterprise"]
const UNKNOWN = ["allow", "ask", "deny"]
const TOOL_MODES = ["allow", "ask", "deny"]
const LOG_COUNT = 100
const INHERIT_VALUE = "__inherit__"
const DEFAULT_VALUE = "__default__"

/**
 * @typedef {"allow_once" | "allow_session" | "allow_project" | "always_allow" | "deny" | "deny_project" | "always_deny"} Decision
 * @typedef {"allow" | "ask" | "deny"} ToolMode
 * @typedef {"network" | "filesystem" | "tools" | "logs"} TabId
 * @typedef {{
 *   id: string,
 *   kind?: "network" | "command",
 *   root: string,
 *   host?: string,
 *   port?: number,
 *   command?: string,
 *   args?: string[],
 *   expires: number,
 * }} AskEvent
 * @typedef {{
 *   ask: AskEvent,
 *   directory?: string,
 *   serverId?: string,
 *   answered: boolean,
 *   busy: boolean,
 *   timer?: TaskHandle,
 * }} PendingAsk
 * @typedef {{
 *   preset?: string,
 *   allow?: string[],
 *   deny?: string[],
 *   unknown?: "allow" | "ask" | "deny",
 *   localhost?: boolean,
 *   readDirs?: string[],
 *   writeDirs?: string[],
 *   tools?: Record<string, ToolMode>,
 * }} PolicyFields
 * @typedef {{
 *   root?: string,
 *   config: PolicyFields,
 *   overrides: PolicyFields,
 *   projectOverrides: PolicyFields,
 *   merged: Required<PolicyFields>,
 *   toolPresets?: Array<{ name: string, description: string, installed: boolean }>,
 *   sandboxPaths?: Array<{ path: string, access: "readwrite" | "readonly" | "denied", reason: string }>,
 * }} PolicyResult
 * @typedef {{
 *   kind?: "network" | "command",
 *   time: string,
 *   decision: string,
 *   host?: string,
 *   port?: number,
 *   command?: string,
 *   args?: string[],
 *   root: string,
 *   mode: string,
 * }} LogEntry
 */

/**
 * @param {ServerResponse} res
 * @returns {string}
 */
function rpcError(res) {
  if (res.json && typeof res.json.message === "string") return res.json.message
  if (res.error) return res.error
  if (res.text) return res.text
  return `RPC failed (status ${res.status})`
}

/**
 * @param {string | undefined} target
 * @returns {TabId | null}
 */
function targetTab(target) {
  if (target === "corral.filesystem") return "filesystem"
  if (target === "corral.tools") return "tools"
  if (target === "corral.logs") return "logs"
  if (target === "corral.preset" || target === "corral.unknown" || target === "corral.localhost") return "network"
  return null
}

module.exports = plugin.defineWindow((ctx) => {
  const { Server, Sessions, Dialog, Toast, Notifications, Workspace, I18n, System } = ctx.services

  const changed = ctx.CreateSignal()
  const askChanged = ctx.CreateSignal()

  /** @type {TabId} */
  let tab = "network"
  /** @type {string} */
  let selected = "global"
  let selectedInitialized = false
  /** @type {PolicyResult | null} */
  let policy = null
  /** @type {LogEntry[]} */
  let log = []
  let error = ""
  /** @type {ToolMode} */
  let customToolMode = "ask"
  /** @type {"all" | "network" | "command"} */
  let logFilter = "all"
  /** @type {string | undefined} */
  let lastTarget = undefined
  let loadedOnce = false

  const allowHostEditor = ctx.CreateEditor("")
  const denyHostEditor = ctx.CreateEditor("")
  const readDirEditor = ctx.CreateEditor("")
  const writeDirEditor = ctx.CreateEditor("")
  const customToolEditor = ctx.CreateEditor("")

  ctx.BindHotState(
    () => ({ tab, selected, selectedInitialized, customToolMode, logFilter }),
    (state) => {
      if (!state || typeof state !== "object") return
      if (state.tab) tab = state.tab
      if (typeof state.selected === "string") selected = state.selected
      if (typeof state.selectedInitialized === "boolean") selectedInitialized = state.selectedInitialized
      if (state.customToolMode) customToolMode = state.customToolMode
      if (state.logFilter) logFilter = state.logFilter
    },
  )

  /**
   * @param {string} method
   * @param {Record<string, any>} input
   * @param {ServerRequestOptions} [options]
   * @returns {Promise<any>}
   */
  async function rpc(method, input, options) {
    const res = await Server.RpcAsync("corral", method, input, options)
    if (!res.ok) throw new Error(rpcError(res))
    if (res.json && typeof res.json === "object" && "output" in res.json) return res.json.output
    return res.json
  }

  /** @returns {string[]} */
  function availableRoots() {
    /** @type {Set<string>} */
    const seen = new Set()
    /** @param {string | undefined} dir */
    const add = (dir) => {
      if (dir && dir.startsWith("/") && dir !== "/") seen.add(dir)
    }
    const routed = Sessions.Routed()
    if (routed) add(routed.directory)
    for (const s of Sessions.List()) add(s.directory)
    if (policy) add(policy.root)
    for (const entry of log) add(entry.root)
    return [...seen]
  }

  /** @returns {"global" | "project"} */
  function activeScope() {
    return selected === "global" ? "global" : "project"
  }

  /** @returns {string | undefined} */
  function selectedRoot() {
    return selected === "global" ? undefined : selected
  }

  /** @returns {boolean} */
  function isProject() {
    return activeScope() === "project"
  }

  /** @param {string} [targetRoot] */
  async function refresh(targetRoot) {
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

  /**
   * @param {Record<string, any>} patch
   * @returns {Promise<boolean>}
   */
  async function update(patch) {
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

  /**
   * @param {"allow" | "deny"} list
   * @param {string} name
   */
  const addHost = (list, name) => update({ add: { list, hosts: [name] } })
  /** @param {string} name */
  const removeHost = (name) => update({ forget: [name] })
  /**
   * @param {"read" | "write"} access
   * @param {string} dir
   */
  const addDir = (access, dir) => update({ addDir: { access, dirs: [dir] } })
  /** @param {string} dir */
  const removeDir = (dir) => update({ forgetDir: [dir] })
  /**
   * @param {string} name
   * @param {ToolMode | null} mode
   */
  const setTool = (name, mode) => update({ setTool: { name, mode } })

  /** @param {"read" | "write"} access */
  async function pickDir(access) {
    const dir = await Workspace.PickDirectoryAsync({ title: I18n.T(`dirs.${access}Title`) })
    if (dir) await addDir(access, dir)
  }

  // Approval dialog queue -------------------------------------------------------------------------

  /** @type {PendingAsk[]} */
  const askQueue = []
  /** @type {Map<string, PendingAsk>} */
  const asksById = new Map()
  /** @type {string | null} */
  let activeAskId = null

  function showNextAsk() {
    if (activeAskId && asksById.has(activeAskId)) return
    const next = askQueue.find((entry) => !entry.answered)
    if (!next) {
      activeAskId = null
      if (Dialog.IsOpen("ask")) Dialog.Close()
      askChanged.Fire()
      return
    }
    activeAskId = next.ask.id
    askChanged.Fire()
    Dialog.Open("ask", { id: next.ask.id })
  }

  /** @param {string} id */
  function closeAsk(id) {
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
      askChanged.Fire()
    }
  }

  /**
   * @param {PendingAsk} entry
   * @param {Decision} decision
   */
  async function answerAsk(entry, decision) {
    if (entry.answered) return
    entry.answered = true
    entry.busy = true
    askChanged.Fire()
    try {
      /** @type {ServerRequestOptions} */
      const opts = {}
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

  /**
   * @param {AskEvent} ask
   * @param {string | undefined} directory
   * @param {string | undefined} serverId
   */
  function enqueueAsk(ask, directory, serverId) {
    if (!ask || !ask.id || asksById.has(ask.id)) return
    const waitSeconds = Math.max(0, (ask.expires - System.Now()) / 1000)
    /** @type {PendingAsk} */
    const entry = {
      ask,
      directory: directory || ask.root,
      serverId,
      answered: false,
      busy: false,
    }
    entry.timer = task.delay(waitSeconds, () => closeAsk(ask.id))
    asksById.set(ask.id, entry)
    askQueue.push(entry)

    const isCommand = ask.kind === "command"
    Notifications.Notify({
      id: ask.id,
      title: I18n.T(isCommand ? "ask.commandTitle" : "ask.title"),
      body: isCommand
        ? I18n.T("ask.commandNotify", { command: ask.command || "", project: basename(ask.root) })
        : I18n.T("ask.notify", { host: `${ask.host}:${ask.port}`, project: basename(ask.root) }),
    })

    showNextAsk()
  }

  Server.OnEvent("rpc.corral.ask").Connect((event) => {
    enqueueAsk(/** @type {AskEvent} */ (event.data), event.directory, event.serverId)
  })

  Server.OnEvent("rpc.corral.settled").Connect((event) => {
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
  })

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
      const isCommand = ask.kind === "command"
      const subject = isCommand ? formatCommand(ask.command, ask.args) : `${ask.host}:${ask.port}`

      return view.Memo("ask-dialog", `${ask.id}:${entry.busy}:${askChanged.Version()}`, () =>
        ui.col({ w: "full", gap: 16, pb: 16 }, [
          ui.dialogHeader({
            title: I18n.T(isCommand ? "ask.commandTitle" : "ask.title"),
            description: I18n.T(isCommand ? "ask.commandDescription" : "ask.description", {
              project: basename(ask.root),
              root: ask.root,
            }),
          }),
          ui.box({ px: 16 }, [
            ui.text(subject, { mono: true, weight: "semibold", wrap: true, selectable: true }),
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

  // Settings page ---------------------------------------------------------------------------------

  /**
   * @param {boolean | undefined} inConfig
   * @param {boolean | undefined} inGlobal
   * @param {boolean | undefined} inProject
   * @returns {string | undefined}
   */
  function sourceTags(inConfig, inGlobal, inProject) {
    /** @type {string[]} */
    const tags = []
    if (inConfig) tags.push(I18n.T("host.fromConfig"))
    if (inGlobal) tags.push(I18n.T("host.fromGlobal"))
    if (inProject) tags.push(I18n.T("host.fromProject"))
    return tags.length ? tags.join(" · ") : undefined
  }

  /**
   * @param {"allow" | "deny"} kind
   * @returns {UiNode}
   */
  function renderHostList(kind) {
    const current = policy
    const names = (current && current.merged[kind]) || []
    const editor = kind === "allow" ? allowHostEditor : denyHostEditor

    const submit = async () => {
      const name = editor.Text().trim()
      if (name && (await addHost(kind, name))) {
        editor.SetText("")
      }
    }

    /** @param {string} name */
    const removable = (name) => {
      if (!current) return false
      return isProject()
        ? Boolean(current.projectOverrides && current.projectOverrides[kind] && current.projectOverrides[kind].includes(name))
        : Boolean(current.overrides && current.overrides[kind] && current.overrides[kind].includes(name))
    }

    /** @type {UiNode[]} */
    const rows = [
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

  /**
   * @param {"read" | "write"} access
   * @returns {UiNode}
   */
  function renderDirList(access) {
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

    /** @param {string} dir */
    const removable = (dir) => {
      if (!current) return false
      return isProject()
        ? Boolean(current.projectOverrides && current.projectOverrides[key] && current.projectOverrides[key].includes(dir))
        : Boolean(current.overrides && current.overrides[key] && current.overrides[key].includes(dir))
    }

    /** @type {UiNode[]} */
    const rows = [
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

  /** @returns {UiNode} */
  function renderToolsView() {
    const current = policy
    const presets = (current && current.toolPresets) || []
    const presetMap = new Map(presets.map((p) => [p.name, p]))

    /** @type {Set<string>} */
    const nameSet = new Set()
    if (current) {
      for (const k of Object.keys(current.config.tools || {})) nameSet.add(k)
      for (const k of Object.keys(current.overrides.tools || {})) nameSet.add(k)
      for (const k of Object.keys((current.projectOverrides && current.projectOverrides.tools) || {})) nameSet.add(k)
    }
    const configuredNames = [...nameSet].sort()
    const availablePresets = presets.filter((preset) => !nameSet.has(preset.name))

    /** @param {string} name */
    const globalModeOf = (name) =>
      (current && current.overrides.tools && current.overrides.tools[name]) ||
      (current && current.config.tools && current.config.tools[name])

    /** @param {string} name */
    const valueOf = (name) => {
      if (!current) return DEFAULT_VALUE
      if (isProject()) return (current.projectOverrides && current.projectOverrides.tools && current.projectOverrides.tools[name]) || INHERIT_VALUE
      return (current.overrides.tools && current.overrides.tools[name]) || (current.config.tools && current.config.tools[name]) || DEFAULT_VALUE
    }

    /** @param {string} name */
    const optionsOf = (name) => {
      const globalMode = globalModeOf(name)
      const inheritedLabel = globalMode ? I18n.T(`tools.mode.${globalMode}`) : I18n.T("tools.mode.default")
      return [
        isProject()
          ? { value: INHERIT_VALUE, label: I18n.T("scope.inherit", { value: inheritedLabel }) }
          : { value: DEFAULT_VALUE, label: I18n.T("tools.mode.remove") },
        ...TOOL_MODES.map((m) => ({ value: m, label: I18n.T(`tools.mode.${m}`) })),
      ]
    }

    const addCustom = async () => {
      const name = customToolEditor.Text().trim()
      if (!name) return
      if (await setTool(name, customToolMode)) {
        customToolEditor.SetText("")
      }
    }

    /** @type {UiNode[]} */
    const rows = [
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
            label: I18n.T("tools.modeLabel"),
            options: TOOL_MODES.map((m) => ({ value: m, label: I18n.T(`tools.mode.${m}`) })),
            value: customToolMode,
            onChange: (event) => {
              if (event.value) {
                customToolMode = /** @type {ToolMode} */ (event.value)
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
        /** @type {string[]} */
        const parts = []
        if (preset) parts.push(preset.description)
        const tags = sourceTags(
          Boolean(current && current.config.tools && current.config.tools[name]),
          Boolean(current && current.overrides.tools && current.overrides.tools[name]),
          Boolean(current && current.projectOverrides && current.projectOverrides.tools && current.projectOverrides.tools[name]),
        )
        if (tags) parts.push(tags)
        const title = preset && !preset.installed ? `${name} · ${I18n.T("tools.notInstalled")}` : name
        rows.push(
          ui.settingsRow(
            {
              key: `tool:${name}`,
              id: `corral.tools.${name}`,
              title,
              description: parts.length ? parts.join(" · ") : undefined,
            },
            ui.select({
              label: name,
              options: optionsOf(name),
              value: valueOf(name),
              onChange: (event) => {
                if (!event.value) return
                const mode = event.value === INHERIT_VALUE || event.value === DEFAULT_VALUE ? null : /** @type {ToolMode} */ (event.value)
                void setTool(name, mode)
              },
            }),
          ),
        )
      }
    }

    return ui.settingsList({ title: I18n.T("tools.title") }, rows)
  }

  /** @returns {UiNode} */
  function renderLogsView() {
    const filtered = log.filter((entry) => {
      const kind = entry.kind || "network"
      return logFilter === "all" || kind === logFilter
    })

    /** @type {UiNode[]} */
    const rows = [
      ui.settingsRow(
        {
          id: "corral.logs",
          title: I18n.T("log.filterTitle"),
          description: I18n.T("log.filterDescription"),
        },
        ui.select({
          label: I18n.T("log.filterTitle"),
          options: [
            { value: "all", label: I18n.T("log.filterAll") },
            { value: "network", label: I18n.T("log.filterNetwork") },
            { value: "command", label: I18n.T("log.filterCommand") },
          ],
          value: logFilter,
          onChange: (event) => {
            if (event.value) {
              logFilter = /** @type {"all" | "network" | "command"} */ (event.value)
              changed.Fire()
            }
          },
        }),
      ),
    ]

    if (filtered.length === 0) {
      rows.push(ui.settingsRow({ id: "corral.logs.none", title: I18n.T("log.none") }))
    } else {
      filtered.forEach((entry, index) => {
        const isCmd = entry.kind === "command"
        const title = isCmd ? formatCommand(entry.command, entry.args) : `${entry.host}:${entry.port}`
        const ms = Date.parse(entry.time)
        const when = Number.isFinite(ms) ? I18n.Date(ms, "dateTime") : entry.time
        const description = `${when} · ${entry.decision} · ${basename(entry.root)}`

        /** @type {UiNode | undefined} */
        let control = undefined
        if (!isCmd && entry.host && isConcreteHost(entry.host)) {
          const targetHost = entry.host
          control = ui.row({ gap: 8 }, [
            ui.button({ text: I18n.T("log.allow"), size: "small", onPress: () => addHost("allow", targetHost) }),
            ui.button({ text: I18n.T("log.deny"), size: "small", onPress: () => addHost("deny", targetHost) }),
          ])
        } else if (isCmd && entry.command) {
          const targetCmd = entry.command
          control = ui.row({ gap: 8 }, [
            ui.button({ text: I18n.T("log.allow"), size: "small", onPress: () => setTool(targetCmd, "allow") }),
            ui.button({ text: I18n.T("log.deny"), size: "small", onPress: () => setTool(targetCmd, "deny") }),
          ])
        }

        rows.push(
          ui.settingsRow(
            {
              key: `log:${index}:${entry.time}:${title}`,
              id: `corral.log.${index}`,
              title,
              description,
            },
            control,
          ),
        )
      })
    }

    return ui.settingsList({ title: I18n.T("log.title") }, rows)
  }

  /** @type {Array<{ id: TabId, label: string }>} */
  const tabIds = [
    { id: "network", label: "tab.network" },
    { id: "filesystem", label: "tab.filesystem" },
    { id: "tools", label: "tab.tools" },
    { id: "logs", label: "tab.logs" },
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
      { id: "corral.tools", title: I18n.T("tab.tools"), keywords: "cli tools aws glab gh kubectl terraform" },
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
        I18n.Locale().id,
        allowHostEditor.Version(),
        denyHostEditor.Version(),
        readDirEditor.Version(),
        writeDirEditor.Version(),
        customToolEditor.Version(),
      ].join(":")

      return view.Memo("settings", memoVersion, () => {
        /** @type {UiNode[]} */
        const sections = [
          ui.row(
            { gap: 8, wrap: true },
            tabIds.map((item) =>
              ui.button({
                key: `tab:${item.id}`,
                text: I18n.T(item.label),
                size: "small",
                variant: tab === item.id ? "contrast" : "ghost-muted",
                onPress: () => {
                  tab = item.id
                  changed.Fire()
                },
              }),
            ),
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
            ui.settingsList({ title: I18n.T("scope.sectionTitle") }, [
              ui.settingsRow(
                {
                  id: "corral.scope",
                  title: I18n.T("scope.title"),
                  description:
                    isProject() && root
                      ? I18n.T("scope.projectDescription", { project: basename(root), root })
                      : I18n.T("scope.globalDescription"),
                },
                ui.select({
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
              ),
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
          const presetValue = isProject() ? (current.projectOverrides && current.projectOverrides.preset) || INHERIT_VALUE : globalPreset
          const unknownValue = isProject() ? (current.projectOverrides && current.projectOverrides.unknown) || INHERIT_VALUE : globalUnknown
          const localhostValue = isProject()
            ? current.projectOverrides && current.projectOverrides.localhost !== undefined
              ? current.projectOverrides.localhost
                ? "on"
                : "off"
              : INHERIT_VALUE
            : globalLocalhost
              ? "on"
              : "off"

          if (tab === "network") {
            sections.push(
              ui.settingsList({ title: I18n.T("network.title") }, [
                ui.settingsRow(
                  {
                    id: "corral.preset",
                    title: I18n.T("preset.title"),
                    description: I18n.T("preset.description"),
                  },
                  ui.select({
                    label: I18n.T("preset.title"),
                    options: [
                      ...(isProject() ? [{ value: INHERIT_VALUE, label: I18n.T("scope.inherit", { value: globalPreset }) }] : []),
                      ...PRESETS.map((value) => ({ value, label: value })),
                    ],
                    value: presetValue,
                    onChange: (event) => {
                      if (!event.value) return
                      void update({ preset: event.value === INHERIT_VALUE ? null : event.value })
                    },
                  }),
                ),
                ui.settingsRow(
                  {
                    id: "corral.unknown",
                    title: I18n.T("unknown.title"),
                    description: I18n.T("unknown.description"),
                  },
                  ui.select({
                    label: I18n.T("unknown.title"),
                    options: [
                      ...(isProject()
                        ? [{ value: INHERIT_VALUE, label: I18n.T("scope.inherit", { value: I18n.T(`unknown.${globalUnknown}`) }) }]
                        : []),
                      ...UNKNOWN.map((value) => ({ value, label: I18n.T(`unknown.${value}`) })),
                    ],
                    value: unknownValue,
                    onChange: (event) => {
                      if (!event.value) return
                      void update({ unknown: event.value === INHERIT_VALUE ? null : event.value })
                    },
                  }),
                ),
                ui.settingsRow(
                  {
                    id: "corral.localhost",
                    title: I18n.T("localhost.title"),
                    description: I18n.T("localhost.description"),
                  },
                  isProject()
                    ? ui.select({
                        label: I18n.T("localhost.title"),
                        options: [
                          {
                            value: INHERIT_VALUE,
                            label: I18n.T("scope.inherit", { value: I18n.T(globalLocalhost ? "localhost.on" : "localhost.off") }),
                          },
                          { value: "on", label: I18n.T("localhost.on") },
                          { value: "off", label: I18n.T("localhost.off") },
                        ],
                        value: localhostValue,
                        onChange: (event) => {
                          if (!event.value) return
                          void update({ localhost: event.value === INHERIT_VALUE ? null : event.value === "on" })
                        },
                      })
                    : ui.switch({
                        label: I18n.T("localhost.title"),
                        checked: globalLocalhost,
                        onChange: (event) => {
                          if (typeof event.checked === "boolean") void update({ localhost: event.checked })
                        },
                      }),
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
              ui.settingsList(
                { title: I18n.T("dirs.effectiveTitle") },
                paths.map((entry, idx) =>
                  ui.settingsRow(
                    {
                      key: `path:${idx}:${entry.path}`,
                      id: `corral.path.${idx}`,
                      title: entry.path,
                      description: entry.reason,
                    },
                    ui.badge({ text: I18n.T(`dirs.access.${entry.access}`) }),
                  ),
                ),
              ),
            )
          } else if (tab === "tools") {
            sections.push(renderToolsView())
          } else if (tab === "logs") {
            sections.push(renderLogsView())
          }
        }

        return ui.col({ w: "full", gap: 16 }, sections)
      })
    },
  })
})
