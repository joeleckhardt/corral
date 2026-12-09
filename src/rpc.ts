import { Rpc } from "@opencode/plugin/rpc"

export const DECISIONS = ["allow_once", "allow_session", "always_allow", "deny", "always_deny"] as const
export type Decision = (typeof DECISIONS)[number]

export interface PolicyFields {
  preset?: string
  allow?: string[]
  deny?: string[]
  unknown?: "allow" | "ask" | "deny"
  localhost?: boolean
}

export interface PolicyUpdate {
  preset?: string
  unknown?: "allow" | "ask" | "deny"
  localhost?: boolean
  add?: { list: "allow" | "deny"; hosts: string[] }
  forget?: string[]
}

export interface PolicyResult {
  configFile: string
  overridesFile: string
  config: PolicyFields
  overrides: PolicyFields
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
