// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** review03_test.go: the web review's must-fix findings (03-M2, M3, M4; M7 is in admin.test.ts). */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Req, Res } from "../../src/web/http.ts"
import { imageBody, imageForm } from "../../src/web/labimage.ts"
import { task } from "../../src/web/models.ts"
import { Templates } from "../../src/web/template/exec.ts"
import { chose } from "../../src/web/welcome.ts"
import { catalog } from "../runtime/llmtest.ts"
import { type APICall, answer, bodyJSON, installedRoot, plainUI, send, wrap } from "./harness.ts"

describe("review 03", () => {
  test("TestWelcomeGETsFinishOnlyThePersonsOwnInstall", async () => {
    const cat = await catalog()
    const chat = cat.all().find((s) => task(s)[0] === "Chat")?.modelId ?? ""
    let actions: Array<unknown> = []
    const call: APICall = (_p, method, _path, _ct, body) => {
      if (method === "POST") actions.push(bodyJSON(body).action)
      return answer(200, `{"state":"complete","models":[{"id":"${chat}","installed":true}]}`)
    }
    const web = plainUI({ noAuth: true, catalog: cat, rootDir: installedRoot(cat, chat), call: wrap(call) })
    for (const path of ["/app/welcome/getting?model=" + chat, "/app/welcome/progress?model=" + chat]) {
      actions = []
      const w = await send(web, "GET", path, {
        "HX-Request": "true",
        "X-Localbase-UI": "1",
        "Sec-Fetch-Site": "cross-site"
      })
      expect([path, actions]).toEqual([path, []])
      expect([path, (w.headers.get("HX-Redirect") ?? "") + (w.headers.get("Location") ?? "")]).toEqual([
        path,
        "/app/models"
      ])
    }
    // The person's own install, started by the POST, is still finished by the progress poll.
    const started = new Req({ method: "POST", url: "/app/welcome/get", host: "127.0.0.1:2273", headers: new Headers() })
    started.principal = await Effect.runPromise(web.ui.principal(started))
    chose(web.ui, started, chat)
    actions = []
    const w = await send(web, "GET", "/app/welcome/progress?model=" + chat, { "HX-Request": "true" })
    expect(actions).toEqual(["activate"])
    expect(w.headers.get("HX-Redirect")).toBe("/app/chat?ready=1")
  })

  test("TestTemplateFailureIsWholeAndLogged", async () => {
    const logs: Array<{ level: string; message: string; attrs: Record<string, unknown> }> = []
    const u = plainUI({ noAuth: true, log: (level, message, attrs) => logs.push({ level, message, attrs }) }).ui
    u.pages.set(
      "broken",
      new Templates([
        {
          name: "broken",
          text: `{{define "layout"}}<p>part of a page</p>{{index .Items 5}}{{end}}{{define "piece"}}<p>part</p>{{index .Items 5}}{{end}}`
        }
      ])
    )
    const req = () => new Req({ method: "GET", url: "/app/x", host: "127.0.0.1:2273", headers: new Headers() })
    for (const run of [
      (w: Res) => u.render(req(), w, "broken", { Items: [] }),
      (w: Res) => u.fragment(req(), w, "broken", "piece", { Items: [] }),
      (w: Res) => u.fragment(req(), w, "no-such-page", "piece", undefined)
    ]) {
      logs.length = 0
      const w = new Res()
      await Effect.runPromise(run(w))
      expect(w.code).toBe(500)
      expect(w.text()).not.toContain("part")
      expect(logs.some((l) => l.level === "error" && "template" in l.attrs)).toBe(true)
    }
  })

  test("TestImageStepsAreANumber", async () => {
    const form = async (steps: string) => {
      const r = new Req({
        method: "POST",
        url: "/",
        host: "x",
        headers: new Headers({ "Content-Type": "application/x-www-form-urlencoded" }),
        body: new URLSearchParams({ prompt: "a boat", steps }).toString()
      })
      await Effect.runPromise(r.parseForm(1 << 20))
      return imageForm(r)
    }
    for (const [steps, want] of [
      ["+5", 5],
      ["007", 7],
      ["5", 5]
    ] as const) {
      const { q, msg } = await form(steps)
      expect([steps, msg]).toEqual([steps, ""])
      const sent = JSON.parse(new TextDecoder().decode(imageBody(q))) as Record<string, unknown>
      expect([steps, sent.steps]).toEqual([steps, want])
    }
    for (const steps of ["0", "-3", "abc"])
      expect([steps, (await form(steps)).msg]).toEqual([steps, "steps must be a whole number."])
  })
})
