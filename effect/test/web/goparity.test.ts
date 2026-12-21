// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * net/http behaviour the Go UI gets from the standard library: MaxBytesReader, ParseForm,
 * ParseMultipartForm and FormFile, ServeMux's redirects and Allow header, json.Unmarshal's partial
 * fill. No Go test pins these down; the expected answers are what Go 1.26 does.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Principal } from "../../src/auth/auth.ts"
import { Req, goFileName, parseQuery } from "../../src/web/http.ts"
import { auditBackendChoice } from "../../src/web/imports.ts"
import { decodeVoiceList } from "../../src/web/voices.ts"
import { FakeAPI, answer, get, multipartForm, plainUI, post, send, upload, withCSRF, wrap } from "./harness.ts"

const text = (s: string) => new TextEncoder().encode(s)

/** A body that never ends, counting what was pulled from it. */
const endless = () => {
  const counter = { pulled: 0 }
  const chunk = new Uint8Array(64 << 10)
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      counter.pulled += chunk.length
      c.enqueue(chunk)
    }
  })
  return { stream, counter }
}

/** An upload whose body is a stream. */
const uploadStream = async (web: ReturnType<typeof plainUI>, path: string, body: ReadableStream<Uint8Array>) => {
  const h = new Headers({
    "Content-Type": "multipart/form-data; boundary=b",
    "HX-Request": "true",
    "X-Localbase-Ui": "1",
    "Sec-Fetch-Site": "same-origin"
  })
  withCSRF(web.ui, h)
  const res = await Effect.runPromise(
    web.handle({ method: "POST", url: path, host: "127.0.0.1:2273", headers: h, body })
  )
  return { status: res.status, body: await res.text() }
}

describe("body limits (http.MaxBytesReader)", () => {
  test("a body past the limit is refused without being read whole", async () => {
    const api = new FakeAPI()
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const { stream, counter } = endless()
    const w = await uploadStream(u, "/app/voices", stream)
    expect(w.body).toContain("The recording is too large.")
    expect(api.calls).not.toContain("POST /_localbase/voices multipart/form-data; boundary=b")
    expect(counter.pulled).toBeLessThan((13 << 20) + (256 << 10))
  })

  test("a body that cannot be read is an error, not an empty body", async () => {
    const api = new FakeAPI()
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const broken = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("connection reset"))
      }
    })
    const w = await uploadStream(u, "/app/voices", broken)
    expect(w.body).toContain("The recording is too large.")
    expect(api.calls.filter((c) => c.startsWith("POST"))).toEqual([])
  })

  test("a form post past 64 KiB is a 400", async () => {
    const u = plainUI({ noAuth: true })
    const w = await post(u, "/app/usage/change", { big: "x".repeat(64 << 10) })
    expect([w.status, w.body]).toEqual([400, "Bad request\n"])
  })
})

describe("ParseForm", () => {
  test("url.ParseQuery refuses bad escapes and ';'", () => {
    expect(parseQuery("a=1&b=%zz&c=3").ok).toBe(false)
    expect(parseQuery("a=1&b=%zz&c=3").values.getAll("c")).toEqual(["3"])
    expect(parseQuery("a=1;b=2").ok).toBe(false)
    expect(parseQuery("a=%").ok).toBe(false)
    const ok = parseQuery("a=1+2&&b=%41&c")
    expect(ok.ok).toBe(true)
    expect([...ok.values]).toEqual([
      ["a", "1 2"],
      ["b", "A"],
      ["c", ""]
    ])
  })

  test("a malformed body or query is a 400 before the handler", async () => {
    const u = plainUI({ noAuth: true })
    const fine = await post(u, "/app/usage/change", { a: "1" })
    expect(fine.body).not.toBe("Bad request\n")
    for (const [path, body] of [
      ["/app/usage/change?x=%zz", "a=1"],
      ["/app/usage/change?x=1;y=2", "a=1"],
      ["/app/usage/change", "a=%zz"],
      ["/app/usage/change", "a=1;b=2"]
    ] as const) {
      const h: Record<string, string> = {
        "Content-Type": "application/x-www-form-urlencoded",
        "HX-Request": "true",
        "X-Localbase-Ui": "1"
      }
      const hh = new Headers()
      withCSRF(u.ui, hh)
      hh.forEach((v, k) => (h[k] = v))
      const w = await send(u, "POST", path, h, body)
      expect([path, body, w.status, w.body]).toEqual([path, body, 400, "Bad request\n"])
    }
  })
})

describe("ParseMultipartForm and FormFile", () => {
  test("Part.FileName is the filename's last element", async () => {
    expect(goFileName("")).toBe("")
    expect(goFileName("a.wav")).toBe("a.wav")
    expect(goFileName("../../etc/a.wav")).toBe("a.wav")
    expect(goFileName("dir/")).toBe("dir")
    expect(goFileName("///")).toBe("/")
    const api = new FakeAPI()
    api.reply = answer(200, `{"text":"hi"}`)
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const form = multipartForm([], [["file", "../secret/dir/a.wav", text("RIFF")]])
    await upload(u, "/app/lab/transcribe", form.body, form.ctype)
    expect(api.bodyText).toContain(`filename="a.wav"`)
    expect(api.bodyText).not.toContain("secret")
  })

  test("a part with an empty filename is a value, not the file", async () => {
    const api = new FakeAPI()
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const form = multipartForm([], [["file", "", text("RIFF")]])
    const w = await upload(u, "/app/lab/transcribe", form.body, form.ctype)
    expect(w.body).toContain("Choose or record audio first.")
    expect(api.calls).toEqual([])
  })

  test("a field in the query and the body is the query's", async () => {
    const api = new FakeAPI()
    api.reply = answer(200, `{"text":"hi"}`)
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const form = multipartForm([["language", "es"]], [["file", "a.wav", text("RIFF")]])
    await upload(u, "/app/lab/transcribe?language=fr", form.body, form.ctype)
    expect(api.bodyText).toContain(`name="language"\r\n\r\nfr\r\n`)
  })

  test("a malformed query fails the form", async () => {
    const api = new FakeAPI()
    const u = plainUI({ noAuth: true, call: wrap(api.call) })
    const form = multipartForm([], [["file", "a.wav", text("RIFF")]])
    const w = await upload(u, "/app/lab/transcribe?x=%zz", form.body, form.ctype)
    expect(w.body).toContain("This is too long or could not be read.")
    expect(api.calls).toEqual([])
  })
})

describe("ServeMux", () => {
  const u = plainUI({ noAuth: true })
  test("a 405 names the methods the path takes", async () => {
    for (const m of ["POST", "PUT", "DELETE"]) {
      const w = await send(u, m, "/")
      expect([m, w.status, w.headers.get("Allow"), w.body]).toEqual([m, 405, "GET, HEAD", "Method Not Allowed\n"])
    }
  })

  test("an unclean path is redirected to its clean form", async () => {
    for (const [method, target, want, body] of [
      ["GET", "/app//models", "/app/models", `<a href="/app/models">Temporary Redirect</a>.\n\n`],
      ["GET", "/app/models/m/../../admin", "/app/admin", `<a href="/app/admin">Temporary Redirect</a>.\n\n`],
      ["GET", "/app/./models?x=1", "/app/models?x=1", `<a href="/app/models?x=1">Temporary Redirect</a>.\n\n`],
      ["GET", "//", "/", `<a href="/">Temporary Redirect</a>.\n\n`],
      ["POST", "/app/./voices", "/app/voices", ""],
      // As Go does, the cleaned escaped path is escaped again.
      ["GET", "/app//models/m/a%2Fb%20c", "/app/models/m/a%252Fb%2520c", undefined]
    ] as const) {
      const w = await send(u, method, target)
      expect([target, w.status, w.headers.get("Location")]).toEqual([target, 307, want])
      if (body !== undefined) expect(w.body).toBe(body)
    }
  })

  test("a path that needs a trailing slash is redirected to it", async () => {
    for (const [method, target, want] of [
      ["POST", "/app", "/app/"],
      ["POST", "/app?x=1", "/app/?x=1"],
      ["GET", "/app/models/m", "/app/models/m/"]
    ] as const) {
      const w = await send(u, method, target)
      expect([target, w.status, w.headers.get("Location")]).toEqual([target, 307, want])
    }
  })

  test("escaped slashes stay in a wildcard", async () => {
    const w = await get(u, "/app/assets/no%2Fsuch")
    expect(w.status).toBe(404)
    expect((await get(u, "/foo")).status).toBe(404)
    expect((await send(u, "POST", "/foo")).status).toBe(404)
  })
})

describe("auditBackendChoice", () => {
  const audited = async (deps: Parameters<typeof plainUI>[0], principal: Principal | undefined) => {
    const lines: Array<Record<string, unknown>> = []
    const u = plainUI({ ...deps, log: (_l, _m, attrs) => lines.push(attrs) })
    const r = new Req({ method: "POST", url: "/app/models/backend/m", host: "127.0.0.1:2273", headers: new Headers() })
    r.principal = principal
    await Effect.runPromise(auditBackendChoice(u.ui, r, "set", "m", "b"))
    return lines.map((l) => [l.actor_kind, l.actor_id])
  }
  const person: Principal = { kind: "browser-session", id: "owner-1", name: "", permissions: [] }
  const noAuthPrincipal: Principal = { kind: "browser-session", id: "no-auth", name: "", permissions: [] }

  test("under --no-auth the actor is the gateway's browser principal, else the environment", async () => {
    expect(await audited({ noAuth: true }, noAuthPrincipal)).toEqual([["environment", ""]])
    expect(await audited({ noAuth: true, principal: () => Effect.succeed(undefined) }, noAuthPrincipal)).toEqual([
      ["environment", ""]
    ])
    expect(await audited({ noAuth: true, principal: () => Effect.succeed(person) }, noAuthPrincipal)).toEqual([
      ["browser-session", "owner-1"]
    ])
  })

  test("signed in, the actor is the person", async () => {
    expect(await audited({ principal: () => Effect.succeed(person) }, person)).toEqual([["browser-session", "owner-1"]])
  })
})

describe("decodeVoiceList (json.Unmarshal)", () => {
  test("a value of the wrong type fails, and the rest is still read", () => {
    const got = decodeVoiceList(text(`{"data":[{"id":"v1","name":"A"}],"canManage":"yes","consentStatement":"c"}`))
    expect(got.ok).toBe(false)
    expect(got.list.Data?.map((v) => v.ID)).toEqual(["v1"])
    expect(got.list.ConsentStatement).toBe("c")
    expect(got.list.CanManage).toBe(false)
  })

  test("a body that isn't JSON fills nothing; null is an empty list", () => {
    const bad = decodeVoiceList(text(`{"data":[{"id":"v1"}]`))
    expect(bad.ok).toBe(false)
    expect(bad.list.Data).toBeUndefined()
    expect(decodeVoiceList(text("null")).ok).toBe(true)
    expect(decodeVoiceList(text("[]")).ok).toBe(false)
    expect(decodeVoiceList(text(`{"limits":{"maxVoices":1.5}}`)).ok).toBe(false)
    expect(decodeVoiceList(text(`{"data":[null,{"id":"v2","consent":{"statement":1}}]}`)).list.Data?.[1]?.ID).toBe("v2")
  })
})
