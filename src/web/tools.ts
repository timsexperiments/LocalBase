// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Tools: the tool servers a person adds for their own chats, through /_localbase/tools as that person.
 * What a server says about its tools is a stranger's text, shown as text. A secret never comes back here.
 */
import { Effect } from "effect"
import { isObject } from "../shared/guards.ts"
import type { UI } from "./core.ts"
import type { Req, Res } from "./http.ts"
import { field, num, records, str } from "./json.ts"

const PATH = "/_localbase/tools"

/** An input of a tool, as its schema describes it. */
const inputsOf = (schema: unknown) => {
  const properties = field(schema, "properties")
  const required = field(schema, "required")
  if (!isObject(properties)) return []
  return Object.entries(properties).map(([name, p]) => {
    const type = field(p, "type")
    return {
      Name: name,
      Type: (Array.isArray(type) ? type : [type]).filter((t) => typeof t === "string").join(" or "),
      About: str(field(p, "description")),
      Required: Array.isArray(required) && required.includes(name)
    }
  })
}

const toolView = (t: Readonly<Record<string, unknown>>, at: number) => ({
  At: at,
  Name: str(t.name),
  Title: str(t.title) || str(t.name),
  Description: str(t.description),
  Digest: str(t.digest),
  On: t.on === true,
  New: t.state === "new",
  Changed: t.state === "changed",
  Allowed: t.allowed === true,
  Marked: str(t.marked),
  Inputs: inputsOf(t.inputs)
})

/** A server and its form as they are, or with what was typed when that wasn't saved. */
const serverView = (v: Readonly<Record<string, unknown>>, ownNetwork: boolean) => {
  const tools = records(v.tools).map(toolView)
  return {
    ID: str(v.id),
    Name: str(v.name),
    Address: str(v.address),
    LeftOut: num(v.left_out),
    On: tools.filter((t) => t.On).length,
    Tools: tools,
    Form: {
      ID: str(v.id),
      Name: str(v.name),
      Address: str(v.address),
      OnOwnNetwork: v.own_network === true,
      Header: str(v.header),
      HasSecret: v.has_secret === true,
      MayOwnNetwork: ownNetwork,
      Error: ""
    }
  }
}

const decodeList = (v: unknown) =>
  isObject(v) && Array.isArray(v.servers)
    ? {
        ownNetwork: v.own_network === true,
        servers: records(v.servers).map((s) => serverView(s, v.own_network === true))
      }
    : undefined

const pageData = Effect.fnUntraced(function* (u: UI, r: Req, said: { Notice?: string; Failed?: boolean } = {}) {
  const got = yield* u.api(r, "GET", PATH, undefined, decodeList).pipe(
    Effect.match({
      onSuccess: (a) => ({ ...a, error: "" }),
      onFailure: (e) => ({ servers: [], ownNetwork: false, error: e.message })
    })
  )
  return {
    ...said,
    Error: got.error,
    Servers: got.servers,
    Add: {
      ID: "",
      Name: "",
      Address: "",
      OnOwnNetwork: false,
      Header: "",
      HasSecret: false,
      MayOwnNetwork: got.ownNetwork,
      Error: ""
    }
  }
})

export const toolsPage = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  yield* u.render(r, w, "tools", yield* pageData(u, r))
})

/** Answers with everything as it is now, in place of whatever the request came from. */
const body = Effect.fnUntraced(function* (u: UI, r: Req, w: Res, Notice: string, Failed = false) {
  w.headers.set("HX-Retarget", "#tools-body")
  w.headers.set("HX-Reswap", "outerHTML")
  yield* u.fragment(w, "tools", "tools-body", yield* pageData(u, r, { Notice, Failed }))
})

const offers = (v: unknown) => {
  const n = records(field(v, "tools")).length
  return n === 0 ? "It offers no tools LocalBase can use." : `It offers ${n} ${n === 1 ? "tool" : "tools"}.`
}

/** Adds a server, or changes one. What can't be saved comes back in its form, without the secret. */
export const toolSave = Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
  const id = r.pathValue("id")
  const typed = {
    name: r.postFormValue("name").trim(),
    address: r.postFormValue("address").trim(),
    own_network: r.postFormValue("own_network") === "on",
    header: r.postFormValue("header").trim()
  }
  const secret = r.postFormValue("secret").trim()
  const forget = r.postFormValue("forget") === "on"
  const send = id === "" || secret !== "" ? { ...typed, secret } : forget ? { ...typed, header: "", secret: "" } : typed
  const got = yield* Effect.result(
    u.api(r, id === "" ? "POST" : "PATCH", id === "" ? PATH : `${PATH}/${encodeURIComponent(id)}`, send, (v) =>
      isObject(v) ? v : undefined
    )
  )
  if (got._tag === "Success")
    return yield* body(
      u,
      r,
      w,
      id === "" ? `Added ${str(got.success.name)}. ${offers(got.success)}` : `Saved ${str(got.success.name)}.`
    )
  yield* u.fragment(w, "tools", "tool-form", {
    ID: id,
    Name: typed.name,
    Address: typed.address,
    OnOwnNetwork: typed.own_network,
    Header: typed.header,
    HasSecret: r.postFormValue("had_secret") === "on",
    MayOwnNetwork: r.postFormValue("may_own_network") === "on",
    Error: got.failure.message
  })
})

const act = (
  method: string,
  part: (r: Req) => string,
  said: (r: Req, v: unknown) => string,
  send: (r: Req) => Record<string, unknown> | undefined = () => undefined
) =>
  Effect.fnUntraced(function* (u: UI, r: Req, w: Res) {
    const path = `${PATH}/${encodeURIComponent(r.pathValue("id"))}${part(r)}`
    const { notice, failed } = yield* u
      .api(r, method, path, send(r), (v) => v)
      .pipe(
        Effect.match({
          onSuccess: (v) => ({ notice: said(r, v), failed: false }),
          onFailure: (e) => ({ notice: e.message, failed: true })
        })
      )
    yield* body(u, r, w, notice, failed)
  })

export const toolRemove = act(
  "DELETE",
  () => "",
  () => "Removed the server and its secret."
)

export const toolRefresh = act(
  "POST",
  () => "/refresh",
  (_r, v) => `${str(field(v, "name"))} answers. ${offers(v)}`
)

/** Turns a tool on or off, or makes one ask again. */
export const toolChoose = act(
  "PATCH",
  () => "/tool",
  (r) => (r.postFormValue("ask") === "on" ? "It asks before each use again." : ""),
  (r) => ({
    tool: r.postFormValue("tool"),
    digest: r.postFormValue("digest"),
    ...(r.postFormValue("ask") === "on" ? { always: false } : { on: r.postFormValue("on") === "on" })
  })
)
