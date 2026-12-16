import { Rpc } from "@opencode/plugin/rpc"

export const DECISIONS = ["allow_once", "allow_session", "allow_project", "always_allow", "deny", "deny_project", "always_deny"] as const
export type Decision = (typeof DECISIONS)[number]
export type PolicyScope = "global" | "project"

export interface PolicyFields {
  preset?: string
  allow?: string[]
  deny?: string[]
  unknown?: "allow" | "ask" | "deny"
  localhost?: boolean
}

export interface PolicyUpdate {
  scope?: PolicyScope
  root?: string
  preset?: string | null
  unknown?: "allow" | "ask" | "deny" | null
  localhost?: boolean | null
  add?: { list: "allow" | "deny"; hosts: string[] }
  forget?: string[]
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
}

export interface LogEntry {
  time: string
  decision: string
  host: string
  port: number
  root: string
  mode: string
}

export interface AskEvent {
  id: string
  root: string
  host: string
  port: number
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
