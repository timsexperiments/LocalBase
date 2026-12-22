// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import type { Principal } from "../../src/auth/auth.ts"
import { Browser } from "../../src/auth/browser.ts"
import * as Store from "../../src/store/store.ts"
import { STATIC_FILES, TEMPLATE_FILES } from "../../src/web/assets.ts"
import { PAGES } from "../../src/web/core.ts"
import { CSRF_COOKIE, CSRF_HEADER } from "../../src/web/csrf.ts"
import { staticFile, stylesheetURL, themeColor, versionOf } from "../../src/web/assets.ts"
import * as F from "../../src/web/funcs.ts"
import { EMPTY_HOST, hostName } from "../../src/web/host.ts"
import type { CatalogRow } from "../../src/web/models.ts"
import { task } from "../../src/web/models.ts"
import { type WelcomeChoice, chooseFrom, installFailure, installWords, paceLeft } from "../../src/web/welcome.ts"
import { REPO } from "../fixture.ts"
import { catalog, tempDir } from "../runtime/llmtest.ts"
import { type APICall, answer, bodyJSON, get, plainUI, post, signedIn, wrap } from "./harness.ts"

const WEB = join(REPO, "assets/web")

describe("assets", () => {
  test("every file under assets/web/static is embedded, byte for byte", () => {
    const want: Array<string> = []
    const walk = (dir: string, rel: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = rel === "" ? e.name : rel + "/" + e.name
        if (e.isDirectory()) walk(join(dir, e.name), r)
        else want.push(r)
      }
    }
    walk(join(WEB, "static"), "")
    expect(STATIC_FILES.map(([n]) => n).sort()).toEqual(want.filter((n) => !n.endsWith(".DS_Store")).sort())
    for (const name of want) {
      if (name.endsWith(".DS_Store")) continue
      expect(
        Buffer.compare(Buffer.from(staticFile(name) ?? new Uint8Array()), fs.readFileSync(join(WEB, "static", name)))
      ).toBe(0)
    }
  })

  test("every template is embedded as it is", () => {
    const files = fs.readdirSync(join(WEB, "templates")).filter((f) => f.endsWith(".html"))
    expect(Object.keys(TEMPLATE_FILES).sort()).toEqual(files.sort())
    for (const f of files) expect(TEMPLATE_FILES[f]).toBe(fs.readFileSync(join(WEB, "templates", f), "utf8"))
  })

  test("ships the vendored files its pins name", () => {
    const pins = new TextDecoder().decode(staticFile("vendor/PINS"))
    let checked = 0
    for (const line of pins.split("\n")) {
      const f = F.words(line)
      if (f.length < 2 || (f[0] ?? "").startsWith("#")) continue
      const b = staticFile("vendor/" + f[0])
      expect(b).toBeDefined()
      expect(
        createHash("sha256")
          .update(b ?? new Uint8Array())
          .digest("hex")
      ).toBe(f[1] ?? "")
      checked++
    }
    expect(checked).toBeGreaterThan(0)
  })

  test("parses each page's templates when first used", () => {
    const web = plainUI()
    expect(web.ui.pages.size).toBe(0)
    expect(web.ui.page("missing")).toBeUndefined()
    const chat = web.ui.page("chat")
    expect(chat?.has("layout")).toBe(true)
    expect(web.ui.page("chat")).toBe(chat)
    expect(web.ui.pages.size).toBe(1)
    for (const name of PAGES) expect(web.ui.page(name)?.has("layout")).toBe(true)
    expect(web.ui.pages.size).toBe(PAGES.length)
  })

  test("assets are served with their bytes, types and caching", async () => {
    const web = plainUI({ noAuth: true })
    const css = await get(web, "/app/assets/app.css?v=" + versionOf("app.css"))
    expect(css.status).toBe(200)
    expect(css.headers.get("Content-Type")).toBe("text/css; charset=utf-8")
    expect(css.headers.get("Cache-Control")).toContain("immutable")
    expect(css.body).toBe(new TextDecoder().decode(staticFile("app.css")))
    expect((await get(web, "/app/assets/nope.js")).status).toBe(404)
  })
})

describe("theme", () => {
  test("keeps colors in the theme file", () => {
    const hex = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/
    const fn = /\brgba?\(|\bhsla?\(|\boklch\(/
    const six = /#[0-9a-fA-F]{6}\b/
    const check = (path: string, ...patterns: Array<RegExp>) => {
      const b = fs.readFileSync(path, "utf8")
      for (const p of patterns) expect([path, p.exec(b)?.[0]]).toEqual([path, undefined])
    }
    check(join(WEB, "css/input.css"), hex, fn)
    for (const f of fs.readdirSync(join(WEB, "templates")).filter((f) => f.endsWith(".html")))
      check(join(WEB, "templates", f), six, fn)
    for (const f of fs.readdirSync(join(WEB, "static/js")).filter((f) => f.endsWith(".js")))
      check(join(WEB, "static/js", f), six)
  })

  test("takes the browser bar color from the theme", () => {
    expect(themeColor("light")).not.toBe("")
    expect(themeColor("dark")).not.toBe("")
    expect(themeColor("light")).not.toBe(themeColor("dark"))
  })

  test("draws the memory gauge", () => {
    const count = (s: ReadonlyArray<F.GaugeSegment>, kind: string) => s.filter((x) => x.Kind === kind).length
    const gb = F.GIB
    const s = F.gaugeSegments(37 * gb, 3 * gb, 64 * gb)
    expect([s.length, count(s, "other"), count(s, "models"), count(s, "free")]).toEqual([
      F.GAUGE_SEGMENT_COUNT,
      28,
      2,
      18
    ])
    expect([s[0]?.Kind, s[47]?.Kind, s[28]?.Kind]).toEqual(["other", "free", "models"])
    expect((s[0]?.H ?? 0) < (s[28]?.H ?? 0)).toBe(true)
    let got = F.gaugeSegments(0, gb / 5, 64 * gb)
    expect([count(got, "models"), count(got, "sliver")]).toEqual([0, 1])
    got = F.gaugeSegments(0, 1 << 20, 64 * gb)
    expect([count(got, "models"), count(got, "sliver"), F.gibText(1 << 20)]).toEqual([0, 1, "<0.1 GiB"])
    expect(F.gibText(Math.floor(2 ** 30 / 20))).toBe("<0.1 GiB")
    got = F.gaugeSegments(0, 3 * gb, 64 * gb)
    expect([count(got, "models"), count(got, "sliver")]).toEqual([2, 0])
    for (const [a, b, c] of [
      [-1, 0, 64 * gb],
      [0, 0, 0],
      [-1, 3 * gb, 0]
    ] as const)
      expect(count(F.gaugeSegments(a, b, c), "unknown")).toBe(F.GAUGE_SEGMENT_COUNT)
    for (const [state, pressure, busy, word] of [
      ["idle", "healthy", false, "Ready"],
      ["running", "healthy", false, "Ready"],
      ["idle", "healthy", true, "Busy"],
      ["starting", "healthy", true, "Getting the model ready"],
      ["running", "critical", true, "Not enough memory"],
      ["running", "constrained", false, "Memory is tight"],
      ["running", "constrained", true, "Busy"]
    ] as const)
      expect(F.stripWord(state, pressure, false, busy)[0]).toBe(word)
    expect(count(F.gaugeSegments(63 * gb, 1 << 29, 64 * gb), "free")).toBeGreaterThanOrEqual(1)
    expect(count(F.gaugeSegments(64 * gb, 0, 64 * gb), "free")).toBe(0)
  })

  test("names this computer: as configured, then as the gateway says, then by its host name", () => {
    const host = { ...EMPTY_HOST, name: "Attic Mac" }
    expect(hostName("Mac Studio", host)).toBe("Mac Studio")
    expect(hostName("", host)).toBe("Attic Mac")
    expect(hostName("", undefined)).toBe(F.computerName())
  })
})

describe("choosing a download", () => {
  interface Recorded {
    sets: Array<{ name: string; choices: Array<F.DownloadChoice>; recommended: string; ordered: Array<string> }>
    quants: Array<{ quant?: string; low: boolean }>
    models: Array<F.CatalogIdentity>
    matches: Array<{ repo: string; match: string }>
  }
  const recorded = JSON.parse(fs.readFileSync(join(import.meta.dir, "testdata/choice.json"), "utf8")) as Recorded

  test("recommends and orders each recorded repository's files", () => {
    for (const { name, choices, recommended, ordered } of recorded.sets) {
      const best = F.recommendedChoice(choices)
      expect([name, choices[best]?.path ?? ""]).toEqual([name, recommended])
      expect([name, F.orderedChoices(choices).map((i) => choices[i]?.path)]).toEqual([name, ordered])
    }
  })

  test("knows which quantizations are very low-bit", () => {
    for (const { quant, low } of recorded.quants) expect([quant, F.lowQualityQuant(quant)]).toEqual([quant, low])
  })

  test("matches a repository to its qualified catalog model", () => {
    for (const { repo, match } of recorded.matches) {
      const i = F.qualifiedCatalogMatch(repo, recorded.models)
      expect([repo, recorded.models[i]?.ID ?? ""]).toEqual([repo, match])
    }
  })
})

describe("sign-in pages", () => {
  test("allows only the sign-in script on sign-in pages", async () => {
    const u = plainUI({ noAuth: true }).ui
    const req = (url: string, host = "127.0.0.1") => ({ method: "GET", url, host, headers: new Headers() })
    const pages: Record<string, () => Response> = {
      help: () => u.loginHelp(req("/app/login"), 401),
      once: () => u.loginOnce(req("/app/login/once")),
      expired: () => u.loginExpired(req("/app/login/once"), 410),
      "too many": () => u.loginTooMany(req("/app/login/once")),
      unavailable: () => u.loginUnavailable(req("/app/login"), 503),
      "wrong address": () => u.loginWrongAddress(req("/app/login", "other.test"), "https://sign-in.example")
    }
    for (const [name, render] of Object.entries(pages)) {
      const res = render()
      const csp = res.headers.get("Content-Security-Policy") ?? ""
      for (const want of ["default-src 'none'", "style-src 'self'", "font-src 'self'", "base-uri 'none'"])
        expect([name, csp.includes(want)]).toEqual([name, true])
      expect(csp).not.toContain("unsafe-inline")
      expect(csp).not.toContain("unsafe-eval")
      const body = await res.text()
      expect(body).not.toContain("<style")
      expect(body).not.toContain(` style="`)
    }
  })

  test("gives auth's sign-in pages the UI's style sheet", async () => {
    const dir = tempDir()
    const st = await Effect.runPromise(Store.open(join(dir, "local-base.db")))
    const b = new Browser(st, dir, undefined)
    b.stylesheet = stylesheetURL()
    const body = await b.magicLinkPage().text()
    expect(versionOf("app.css")).not.toBe("")
    expect(body).toContain(`<link rel="stylesheet" href="/app/assets/app.css?v=${versionOf("app.css")}">`)
  })

  test("links the same style sheet from every page", async () => {
    const w = await get(plainUI({ noAuth: true }), "/app/chat")
    const m = /<link rel="stylesheet" href="([^"]+)">/.exec(w.body)
    expect(m).not.toBeNull()
    const got = (m?.[1] ?? "").replaceAll("&amp;", "&")
    expect(got).toBe(stylesheetURL())
    expect(got).toContain("?v=")
  })
})

describe("csrf", () => {
  test("accepts a post only with this session's token", async () => {
    const p: Principal = { kind: "browser-session", id: "u", name: "", permissions: ["models:read", "models:manage"] }
    const sent: Array<Record<string, unknown>> = []
    const call: APICall = (_p, method, path, _ct, body) => {
      if (path !== "/_localbase/hf-token") return answer(403, `{"error":{"message":"forbidden"}}`)
      if (method === "POST") sent.push(bodyJSON(body))
      return answer(200, `{"configured":false,"source":null,"envAvailable":false}`)
    }
    const web = plainUI({ ...signedIn(p), call: wrap(call) })
    const page = await get(web, "/app/settings")
    const cookie = page.headers.get("Set-Cookie") ?? ""
    const session = /lb_csrf=([^;]+)/.exec(cookie)?.[1] ?? ""
    expect(session).not.toBe("")
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("SameSite=Strict")
    expect(cookie).toContain("Path=/app")
    expect(page.body).toContain(`"X-CSRF-Token": "${web.ui.csrf.tokenFor(session)}"`)

    const send = (edit: (h: Headers) => void) =>
      post(
        web,
        "/app/settings/hf-token",
        { action: "clear" },
        {
          csrf: false,
          edit: (h) => {
            h.set("Sec-Fetch-Site", "same-origin")
            h.set("Cookie", `${CSRF_COOKIE}=${session}`)
            h.set(CSRF_HEADER, web.ui.csrf.tokenFor(session))
            edit(h)
          }
        }
      ).then((a) => a.status)
    expect(await send(() => {})).toBe(200)
    expect(
      await send((h) => {
        h.delete("HX-Request")
        h.delete("X-Localbase-Ui")
        h.delete(CSRF_HEADER)
        h.set("Origin", "https://evil.example")
        h.set("Sec-Fetch-Site", "cross-site")
      })
    ).toBe(403)
    expect(await send((h) => h.delete(CSRF_HEADER))).toBe(403)
    expect(await send((h) => h.set(CSRF_HEADER, web.ui.csrf.tokenFor("another-session-0123456789abcdefghij")))).toBe(
      403
    )
    expect(sent.length).toBe(1)
  })
})

const row = (r: Partial<CatalogRow> & { ID: string }): CatalogRow => ({
  Name: r.ID,
  Initial: "",
  Task: "Chat",
  DownloadBytes: 0,
  UsesBytes: 0,
  FreeFirstBytes: 0,
  Fit: "",
  Forecast: false,
  MayNotFit: "",
  Installed: false,
  EditsPictures: false,
  ...r
})

describe("welcome", () => {
  test("says what a download is doing", () => {
    for (const [detail, want] of Object.entries({
      "download-progress": "Downloading.",
      "verification-completed": "Checking each file as it arrives.",
      "Preparing installation": "Getting started.",
      "something new": "Working on it."
    }))
      expect(installWords(detail)).toBe(want)
  })

  test("estimates time left from the measured speed", () => {
    const p = new Map<string, { at: number; bytes: number }>()
    const start = 1_000_000
    const unknown = "How long this takes depends on your connection."
    expect(paceLeft(p, "m", start, 0, 3_000_000_000)).toBe(unknown)
    expect(paceLeft(p, "m", start + 10_000, 200_000_000, 3_000_000_000)).toBe(unknown)
    expect(paceLeft(p, "m", start + 20_000, 400_000_000, 3_000_000_000)).toBe("About 3 minutes left.")
    expect(paceLeft(p, "slow", start, 0, 3_000_000_000)).toBe(unknown)
    expect(paceLeft(p, "slow", start + 30_000, 1_000_000, 3_000_000_000)).toBe(unknown)
  })

  test("says why a download stopped", () => {
    const generic = "Installation failed. Check storage, network access, and catalog verification."
    expect(installFailure(generic, 3_000_000_000, 1_000_000_000)).toContain("enough disk space")
    expect(installFailure(generic, 3_000_000_000, 9_000_000_000)).toContain("usually the connection")
    expect(installFailure("Interrupted when the gateway stopped. Install again to resume.", 3e9, 9e9)).toContain(
      "pick up"
    )
  })

  test("picks the smallest model that fits", () => {
    const rows = [
      row({ ID: "big", DownloadBytes: 20_000_000_000, Fit: "fits" }),
      row({ ID: "huge", DownloadBytes: 1_000_000_000, Fit: "wont-fit" }),
      row({ ID: "small", DownloadBytes: 3_000_000_000, Fit: "tight" }),
      row({ ID: "mid", DownloadBytes: 8_000_000_000, Fit: "fits" })
    ]
    const picked = (c: ReadonlyArray<WelcomeChoice>) => {
      let id = ""
      for (const x of c) {
        if (x.Pick) id += x.ID
        expect(x.Small).toBe(!x.Installed && x.DownloadBytes < 5_000_000_000)
      }
      return id
    }
    expect(picked(chooseFrom(rows, 100_000_000_000))).toBe("small")
    expect(picked(chooseFrom(rows, 900_000_000))).toBe("")
    const maybe = [
      row({ ID: "a", DownloadBytes: 9, Fit: "wont-fit", MayNotFit: "May not fit" }),
      row({ ID: "b", DownloadBytes: 5, Fit: "wont-fit", MayNotFit: "May not fit" }),
      row({ ID: "c", DownloadBytes: 1, Fit: "wont-fit", Forecast: true })
    ]
    expect(picked(chooseFrom(maybe, 100))).toBe("b")
    const here = [row({ ID: "here", DownloadBytes: 4_000_000_000, Fit: "fits", Installed: true }), ...rows]
    const c = chooseFrom(here, 100_000_000_000)
    expect(picked(c)).toBe("here")
    expect(c[0]?.Small).toBe(false)
    expect(chooseFrom(here, 0)[0]?.TooBigDisk).toBe(false)
    expect(picked(chooseFrom([...maybe, ...rows], 100_000_000_000))).toBe("small")
    expect(picked(chooseFrom([...maybe, ...here], 100_000_000_000))).toBe("here")
  })

  test("shows memory figures that add up", () => {
    const gb = F.GIB
    for (const [total, available, models] of [
      [64 * gb, 30 * gb, 4 * gb + gb / 2],
      [64 * gb, 42 * gb, Math.floor(gb / 20)],
      [64 * gb, 60 * gb, 12 * gb],
      [64 * gb, 0, 0],
      [64 * gb, 64 * gb, 0],
      [16 * gb, 4 * gb, 80 * gb],
      [64 * gb + 12345, 30 * gb + 777, 3 * gb + 999]
    ]) {
      const [m, o, f] = F.memoryRows(total!, available!, models!)
      expect(m >= 0 && o >= 0 && f >= 0 && m + o + f === total).toBe(true)
      const parsed = (b: number) => parseFloat(F.gibText(b).replace(/^</, ""))
      expect(Math.abs(parsed(m) + parsed(o) + parsed(f) - parsed(total!))).toBeLessThanOrEqual(0.21)
      expect(F.gaugeSegments(o, m, total!).length).toBe(F.GAUGE_SEGMENT_COUNT)
    }
  })

  test("advises only when memory is short", () => {
    for (const p of ["critical", "constrained"]) {
      expect(F.stripAdvice(p, true)).toBe("")
      const a = F.stripAdvice(p, false)
      expect(/[Ff]ree a loaded model/.test(a) && a.includes("You can still send")).toBe(true)
    }
    expect(F.stripAdvice("healthy", false)).toBe("")
    expect(F.stripAdvice("", false)).toBe("")
  })

  test("names a person's storage without saying who they are", () => {
    const a: Principal = { kind: "browser-session", id: "alice@example.com", name: "", permissions: [] }
    const b: Principal = { kind: "browser-session", id: "bob@example.com", name: "", permissions: [] }
    expect(F.personKey(a)).not.toBe("")
    expect(F.personKey(a)).toBe(F.personKey({ ...a }))
    expect(F.personKey(a)).not.toBe(F.personKey(b))
    expect(F.personKey(a)).not.toContain("alice")
  })

  test("has a not-found page", async () => {
    const w = await get(plainUI({ noAuth: true }), "/app/nope")
    expect(w.status).toBe(404)
    expect(w.body).toContain("This page isn’t here")
    expect(w.body).toContain(`href="/app"`)
  })

  test("tells someone with no permissions", async () => {
    const cat = await catalog()
    const p: Principal = { kind: "browser-session", id: "u", name: "someone@example.com", permissions: [] }
    const web = plainUI({ ...signedIn(p), catalog: cat })
    for (const path of ["/app/chat", "/app/models", "/app/settings", "/app/admin", "/app/welcome", "/app/nope"]) {
      const w = await get(web, path)
      expect([path, w.status]).toEqual([path, 403])
      for (const want of [
        "doesn’t have access yet",
        "someone@example.com",
        "data-logout",
        `href="/app/login?switch=1"`
      ])
        expect(w.body).toContain(want)
      expect(w.body).not.toContain("tabbar")
      expect(w.body).not.toContain("/app/models/running")
    }
  })

  test("says a person is signed out", async () => {
    const none = () => Effect.succeed(undefined)
    const w = await get(plainUI({ signInEnabled: true, principal: none }), "/app?signedout=1")
    expect(w.status).toBe(200)
    for (const want of ["You’re signed out", `href="/app/login"`, `href="/app/login?switch=1"`])
      expect(w.body).toContain(want)
    const local = await get(plainUI({ principal: none }), "/app?signedout=1")
    expect(local.body).not.toContain("switch=1")
  })

  test("says sign-in failed", async () => {
    const w = await get(
      plainUI({ signInEnabled: true, principal: () => Effect.succeed(undefined) }),
      "/app?signin=failed"
    )
    expect(w.status).toBe(200)
    expect(w.body).toContain("didn’t work")
    expect(w.body).toContain(`href="/app/login"`)
  })

  test("leads to first run when there is no chat model", async () => {
    const cat = await catalog()
    const ui = plainUI({ noAuth: true, catalog: cat })
    for (const path of ["/app", "/app/"]) expect((await get(ui, path)).headers.get("Location")).toBe("/app/welcome")
    expect((await get(ui, "/app/unknown")).status).toBe(404)
    const chat = cat.all().find((s) => task(s)[0] === "Chat")
    expect(chat).toBeDefined()
    const root = tempDir()
    const dir = join(root, "models", chat!.kind)
    fs.mkdirSync(dir, { recursive: true })
    for (const a of chat!.artifacts) {
      fs.writeFileSync(join(dir, a.filename), "")
      fs.truncateSync(join(dir, a.filename), a.expectedSizeBytes)
    }
    const ready = await get(plainUI({ noAuth: true, catalog: cat, rootDir: root }), "/app")
    expect(ready.headers.get("Location")).toBe("/app/chat")
  })
})
