import { Rpc } from "@opencode/plugin/rpc"

export const DECISIONS = ["allow_once", "allow_session", "allow_project", "always_allow", "deny", "deny_project", "always_deny"] as const
export type Decision = (typeof DECISIONS)[number]
export type PolicyScope = "global" | "project"

export type ToolMode = "allow" | "ask" | "deny"
export type McpMode = "sandbox" | "host" | "deny"

export interface PolicyFields {
  preset?: string
  allow?: string[]
  deny?: string[]
  unknown?: "allow" | "ask" | "deny"
  localhost?: boolean
  readDirs?: string[]
  writeDirs?: string[]
  tools?: Record<string, ToolMode>
  mcp?: Record<string, McpMode>
  execute?: ToolMode
  websearch?: ToolMode
}

export interface PolicyUpdate {
  scope?: PolicyScope
  root?: string
  preset?: string | null
  unknown?: "allow" | "ask" | "deny" | null
  localhost?: boolean | null
  execute?: ToolMode | null
  websearch?: ToolMode | null
  add?: { list: "allow" | "deny"; hosts: string[] }
  forget?: string[]
  addDir?: { access: "read" | "write"; dirs: string[] }
  forgetDir?: string[]
  setTool?: { name: string; mode: ToolMode | null }
  setMcp?: { name: string; mode: McpMode | null }
}

/** An MCP server OpenCode's config declared, as last seen by the plugin. */
export interface McpServerInfo {
  name: string
  type: "local" | "remote"
  url?: string
}

export interface ToolPresetInfo {
  name: string
  description: string
  installed: boolean
}

export interface SandboxPathEntry {
  path: string
  access: "readwrite" | "readonly" | "denied"
  reason: string
}

export interface PolicyResult {
  root?: string
  configFile: string
  overridesFile: string
  projectOverridesFile?: string
  config: PolicyFields
  overrides: PolicyFields
  projectOverrides: PolicyFields
  merged: Required<PolicyFields>
  toolPresets?: ToolPresetInfo[]
  sandboxPaths?: SandboxPathEntry[]
  mcpServers?: McpServerInfo[]
}

export interface LogEntry {
  kind?: "network" | "command" | "tool"
  time: string
  decision: string
  host?: string
  port?: number
  command?: string
  args?: string[]
  root: string
  mode: string
}

export interface AskEvent {
  id: string
  kind?: "network" | "command" | "tool"
  root: string
  host?: string
  port?: number
  command?: string
  args?: string[]
  expires: number
}

const object = { type: "object" } as const
const errors = { invalid: object }

export default Rpc.define({
  id: "corral",
  methods: {
    policy: { input: object, output: object },
    update: { input: object, output: object, errors },
    log: { input: object, output: object, errors },
    answer: { input: object, output: object, errors },
  },
  events: {
    ask: { schema: object },
    settled: { schema: object },
  },
})
