// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { script, useGlobals } from "./support.ts"

const globals = useGlobals()

/** Loads session.js over a stand-in document and clicks its sign-out button. */
const signOut = async (answer: () => Promise<{ ok: boolean }>) => {
  const listeners: Record<string, Array<(event: unknown) => unknown>> = {}
  const element = () => ({
    children: [] as Array<unknown>,
    textContent: "",
    className: "",
    replaceChildren() {
      this.children = []
    },
    append(...more: Array<unknown>) {
      this.children.push(...more)
    },
    addEventListener() {}
  })
  const notice = element()
  const assigned: Array<string> = []
  globals({
    document: {
      hidden: false,
      addEventListener: (name: string, fn: (event: unknown) => unknown) => (listeners[name] ??= []).push(fn),
      getElementById: (id: string) => (id === "session-notice" ? notice : null),
      createElement: element
    },
    location: { assign: (to: string) => assigned.push(to), reload() {} },
    fetch: answer
  })
  await script("session", true)
  const fire = async (name: string, event: unknown) => {
    for (const fn of listeners[name] ?? []) await fn(event)
  }
  const button = { disabled: false, dataset: {} }
  await fire("click", { target: { closest: (s: string) => (s === "[data-logout]" ? button : null) } })
  return { button, assigned, notice, fire }
}

describe("signing out", () => {
  test("goes to the signed-out page once the gateway agrees", async () => {
    const { assigned } = await signOut(async () => ({ ok: true }))
    expect(assigned).toEqual(["/app?signedout=1"])
  })

  test("says so when the gateway refuses, and the button works again", async () => {
    const { assigned, button, notice } = await signOut(async () => ({ ok: false }))
    expect(assigned).toEqual([])
    expect(button.disabled).toBe(false)
    expect(JSON.stringify(notice)).toContain("We couldn’t sign you out")
  })

  test("with no answer at all, says the person is still signed in", async () => {
    const { assigned, button, notice, fire } = await signOut(() => Promise.reject(new Error("offline")))
    expect(assigned).toEqual([])
    expect(button.disabled).toBe(false)
    expect(JSON.stringify(notice)).toContain("You’re still signed in.")
    // A background request failing the same way does not replace it.
    await fire("htmx:sendError", { detail: {} })
    expect(JSON.stringify(notice)).toContain("You’re still signed in.")
  })
})
