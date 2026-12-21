// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** internal/auth/csp_pins_test.go, browser_stylesheet_test.go and signin_failed_log_test.go. */
import { describe, expect, test } from "bun:test"
import { Browser } from "../../src/auth/browser.ts"
import { Sampler } from "../../src/obs/sampler.ts"
import { tempDir } from "../store/helpers.ts"
import { capture, quiet, setup, testStore } from "./helpers.ts"
import { browserFor, FakeIdP, get, login, request } from "./idp.ts"

setup()

describe("sign-in pages", () => {
  test("allow no inline styles", async () => {
    const f = new FakeIdP()
    const b = browserFor(await testStore(), f.fetch, f.registration("one"), f.registration("two"))
    const pages: Record<string, () => Promise<Response>> = {
      "provider chooser": () => quiet(b.startLogin(get("/app/login"))),
      "unknown provider": () =>
        quiet(b.startLogin(request("GET", "/app/login?provider=nope", { Accept: "text/html" }))),
      "magic link page": async () => b.magicLinkPage()
    }
    for (const [name, render] of Object.entries(pages)) {
      const resp = await render()
      const csp = resp.headers.get("Content-Security-Policy") ?? ""
      for (const want of ["default-src 'none'", "style-src 'self'", "font-src 'self'", "base-uri 'none'"])
        expect([name, csp.includes(want)]).toEqual([name, true])
      expect([name, csp.includes("unsafe-inline") || csp.includes("unsafe-eval")]).toEqual([name, false])
      const body = await resp.text()
      expect([name, body.includes("<style") || body.includes(` style="`)]).toEqual([name, false])
    }
  })

  test("each Browser links its own stylesheet", async () => {
    const st = await testStore()
    for (const css of ["/app/assets/app.css?v=aaaaaaaaaaaa", "/app/assets/app.css?v=bbbbbbbbbbbb", ""]) {
      const b = new Browser(st, tempDir(), undefined)
      b.stylesheet = css
      const want = css === "" ? "/app/assets/app.css" : css
      for (let i = 0; i < 50; i++)
        expect(await b.magicLinkPage().text()).toContain(`<link rel="stylesheet" href="${want}">`)
    }
  })
})

describe("failed sign-ins", () => {
  test("are logged sparingly", async () => {
    const f = new FakeIdP()
    const b = browserFor(await testStore(), f.fetch, f.registration())
    b.failedLog = new Sampler(3_600_000, 20) // one interval, however long this takes
    const log = capture()
    await log.runner(b.logHeldBack())
    expect(log.text()).not.toContain("auth.signin-failed-summary")
    for (let i = 0; i < 100; i++) await login(b, f, (q, s) => (q.set("code", ["bad"]), s), log.runner)
    expect(log.lines.filter((l) => l.includes(`"event":"auth.signin-failed"`)).length).toBe(b.failedLog.burst)
    await log.runner(b.logHeldBack())
    await log.runner(b.logHeldBack())
    const summaries = log.lines.filter((l) => l.includes(`"event":"auth.signin-failed-summary"`))
    expect(summaries.length).toBe(1)
    expect(summaries[0]).toContain(`"held_back":80`)
  })
})
