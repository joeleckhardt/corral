import { describe, expect, test } from "bun:test"
import { createTuiAskController } from "../src/tui.ts"
import type { AskEvent, Decision } from "../src/rpc.ts"

function makeHarness() {
  const listeners = new Map<string, Set<(event: any) => void>>()
  const answers: Array<{ input: any; options: any }> = []
  const toasts: any[] = []
  const notifications: any[] = []
  const selectCalls: Array<{ options: any; resolve: (value: Decision | undefined) => void }> = []
  let cleared = 0
  let answerResult: { ok: boolean } | Error = { ok: true }

  const context: any = {
    location: { directory: "/Users/me/Projects/demo" },
    data: {},
    client: {
      rpc: () => ({
        answer: async (input: any, options?: any) => {
          answers.push({ input, options })
          if (answerResult instanceof Error) throw answerResult
          return answerResult
        },
        events: {
          on: (name: string, fn: (event: any) => void) => {
            let set = listeners.get(name)
            if (!set) {
              set = new Set()
              listeners.set(name, set)
            }
            set.add(fn)
            return () => set!.delete(fn)
          },
        },
      }),
    },
    ui: {
      dialog: {
        select: (options: any) =>
          new Promise<Decision | undefined>((resolve) => {
            selectCalls.push({ options, resolve })
          }),
        clear: () => {
          cleared++
          const last = selectCalls.at(-1)
          last?.resolve(undefined)
        },
      },
      toast: {
        show: (opts: any) => toasts.push(opts),
      },
    },
    attention: {
      notify: async (opts: any) => {
        notifications.push(opts)
        return { ok: true, notification: true, sound: false }
      },
    },
  }

  const emit = (name: "ask" | "settled", data: any, location?: { directory: string; workspaceID?: string }) => {
    for (const fn of [...(listeners.get(name) ?? [])]) fn({ type: `rpc.corral.${name}`, data, location })
  }

  const controller = createTuiAskController(context)
  return {
    controller,
    emit,
    answers,
    toasts,
    notifications,
    selectCalls,
    getCleared: () => cleared,
    setAnswerResult: (next: { ok: boolean } | Error) => {
      answerResult = next
    },
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe("tui ask controller", () => {
  test("opens a select dialog on ask, notifies when blurred, and submits the chosen decision", async () => {
    const h = makeHarness()
    try {
      const ask: AskEvent = {
        id: "a1",
        kind: "network",
        root: "/Users/me/Projects/demo",
        host: "api.example.com",
        port: 443,
        expires: Date.now() + 60_000,
      }
      h.emit("ask", ask, { directory: "/Users/me/Projects/demo", workspaceID: "ws-1" })

      expect(h.selectCalls).toHaveLength(1)
      expect(h.selectCalls[0]!.options.title).toContain("network access")
      expect(h.selectCalls[0]!.options.placeholder).toBe("api.example.com:443")
      expect(h.selectCalls[0]!.options.options.map((o: any) => o.value)).toEqual([
        "deny",
        "allow_once",
        "allow_session",
        "allow_project",
        "always_allow",
        "deny_project",
        "always_deny",
      ])
      expect(h.notifications).toHaveLength(1)
      expect(h.notifications[0].notification).toEqual({ when: "blurred" })

      h.selectCalls[0]!.resolve("allow_project")
      await flush()

      expect(h.answers).toEqual([
        {
          input: { id: "a1", decision: "allow_project" },
          options: { location: { directory: "/Users/me/Projects/demo", workspaceID: "ws-1" } },
        },
      ])
    } finally {
      h.controller.dispose()
    }
  })

  test("dismissing the dialog sends deny and advances to the next queued ask", async () => {
    const h = makeHarness()
    try {
      h.emit("ask", { id: "q1", kind: "tool", root: "/tmp/p", command: "execute", args: ["1+1"], expires: Date.now() + 60_000 })
      h.emit("ask", { id: "q2", kind: "command", root: "/tmp/p", command: "gh", args: ["gh", "pr", "list"], expires: Date.now() + 60_000 })

      expect(h.selectCalls).toHaveLength(1)
      expect(h.selectCalls[0]!.options.title).toContain("execute")
      expect(h.selectCalls[0]!.options.options[2].title).toBe("Allow for this session")

      // Escape / dismiss resolves undefined -> deny
      h.selectCalls[0]!.resolve(undefined)
      await flush()

      expect(h.answers).toHaveLength(1)
      expect(h.answers[0]!.input).toEqual({ id: "q1", decision: "deny" })
      expect(h.selectCalls).toHaveLength(2)
      expect(h.selectCalls[1]!.options.placeholder).toBe("gh pr list")

      h.selectCalls[1]!.resolve("allow_once")
      await flush()
      expect(h.answers[1]!.input).toEqual({ id: "q2", decision: "allow_once" })
    } finally {
      h.controller.dispose()
    }
  })

  test("settled event from another window clears the dialog without sending a duplicate deny", async () => {
    const h = makeHarness()
    try {
      h.emit("ask", { id: "s1", kind: "network", root: "/tmp/p", host: "a.example", port: 443, expires: Date.now() + 60_000 })
      expect(h.selectCalls).toHaveLength(1)

      h.emit("settled", { id: "s1", decision: "allow_once" })
      await flush()

      expect(h.getCleared()).toBe(1)
      expect(h.answers).toHaveLength(0)
    } finally {
      h.controller.dispose()
    }
  })

  test("shows a warning toast when the ask already expired and an error toast on RPC failure", async () => {
    const h = makeHarness()
    try {
      h.setAnswerResult({ ok: false })
      h.emit("ask", { id: "e1", kind: "network", root: "/tmp/p", host: "a.example", port: 443, expires: Date.now() + 60_000 })
      h.selectCalls[0]!.resolve("allow_once")
      await flush()
      expect(h.toasts).toHaveLength(1)
      expect(h.toasts[0].variant).toBe("warning")

      h.setAnswerResult(new Error("denied by policy"))
      h.emit("ask", { id: "e2", kind: "network", root: "/tmp/p", host: "b.example", port: 443, expires: Date.now() + 60_000 })
      h.selectCalls[1]!.resolve("allow_once")
      await flush()
      expect(h.toasts).toHaveLength(2)
      expect(h.toasts[1]).toMatchObject({ variant: "error", message: "denied by policy" })
    } finally {
      h.controller.dispose()
    }
  })
})
