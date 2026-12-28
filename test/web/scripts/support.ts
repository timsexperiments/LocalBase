// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the tests of the pages' scripts share: the scripts, and the browser objects they read. */
import { afterEach } from "bun:test"
import { fileURLToPath } from "node:url"

const WEB = new URL("../../../assets/web/", import.meta.url)

export const TEMPLATES = fileURLToPath(new URL("templates/", WEB))

/** A page script's module. `fresh` loads another instance, for scripts that act as they load. */
export const script = (name: string, fresh = false): Promise<any> =>
  import(fileURLToPath(new URL(`static/js/${name}.js`, WEB)) + (fresh ? `?${Math.random()}` : ""))

/** Stands in for browser globals until the test that called it ends. */
export const useGlobals = () => {
  const before = new Map<string, PropertyDescriptor | undefined>()
  afterEach(() => {
    for (const [name, property] of before) {
      if (property === undefined) delete (globalThis as Record<string, unknown>)[name]
      else Object.defineProperty(globalThis, name, property)
    }
    before.clear()
  })
  return (values: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(values)) {
      if (!before.has(name)) before.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
      Object.defineProperty(globalThis, name, { value, writable: true, configurable: true })
    }
  }
}

export class MemoryStorage {
  readonly items = new Map<string, string>()
  getItem(key: string) {
    return this.items.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.items.set(key, String(value))
  }
  removeItem(key: string) {
    this.items.delete(key)
  }
}

/** An event stream of chat completion chunks. */
export const events = (...data: ReadonlyArray<unknown>) =>
  new Response(data.map((d) => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  })

/** A chat as a page holds it: every message on one line. */
export const chatOf = (messages: ReadonlyArray<object>, more: object = {}) => ({
  id: "c",
  title: "t",
  model: "m",
  updated: 5,
  all: [...messages],
  messages: [...messages],
  ...more
})

export const delta = (delta: object) => ({ choices: [{ index: 0, delta }] })
