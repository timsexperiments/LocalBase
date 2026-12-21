// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * welcome_test.go's tests over the API: first run's Get, the memory strip, the forecast and what a
 * rough figure may say, the computer name, and Running's list of runtimes.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import type { Principal } from "../../src/auth/auth.ts"
import { emptyConfig } from "../../src/store/config.ts"
import * as Store from "../../src/store/store.ts"
import { FIT_LABELS } from "../../src/web/discover.ts"
import * as F from "../../src/web/funcs.ts"
import { Req } from "../../src/web/http.ts"
import type { CatalogRow } from "../../src/web/models.ts"
import { task } from "../../src/web/models.ts"
import { chooseFrom, withForecast } from "../../src/web/welcome.ts"
import { makeUI, type WebUI } from "../../src/web/ui.ts"
import { StepHost, catalog, controller, tempDir } from "../runtime/llmtest.ts"
import { type APICall, answer, bodyJSON, get, installedRoot, llmView, plainUI, post, wrap } from "./harness.ts"

const savedName = process.env.LOCALBASE_COMPUTER_NAME
afterEach(() => {
  if (savedName === undefined) delete process.env.LOCALBASE_COMPUTER_NAME
  else process.env.LOCALBASE_COMPUTER_NAME = savedName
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

const request = (url = "/") => new Req({ method: "GET", url, host: "127.0.0.1:2273", headers: new Headers() })

const sameSite = (h: Headers) => h.set("Sec-Fetch-Site", "same-origin")

/** shellUI: a scratch store, the built-in catalog, an idle LLM view and a memory controller, answering call. */
const shellUI = async (call: APICall): Promise<WebUI> => {
  const dir = tempDir()
  return makeUI({
    noAuth: true,
    call: wrap(call),
    catalog: await catalog(),
    store: await Effect.runPromise(Store.open(join(dir, "local-base.db"))),
    llm: llmView(emptyConfig()),
    rootDir: dir,
    memory: controller(new StepHost(48))
  })
}

const chatModel = async () => {
  const cat = await catalog()
  return { cat, chat: cat.all().find((s) => task(s)[0] === "Chat")?.modelId ?? "" }
}

describe("welcome over the API", () => {
  test("first run offers API and specialist paths without imposing a chat recommendation", async () => {
    const u = await shellUI(() => answer(200, "{}"))
    const home = await get(u, "/app/welcome")
    expect(home.body).toContain('href="/app/connect"')
    expect(home.body).toContain('href="/app/models/get?filter=other"')
    const other = await get(u, "/app/models/get?filter=other")
    expect(other.body).toContain("Embeddings")
    expect(other.body).not.toContain('id="start-here"')
  })
  test("TestWelcomeGetTurnsAnInstalledModelOn", async () => {
    const { cat, chat } = await chatModel()
    for (const c of [
      { name: "today", older: false, want: ["activate"] },
      { name: "older gateway", older: true, want: ["activate", "enable", "activate"] }
    ]) {
      const actions: Array<unknown> = []
      const call: APICall = (_p, _m, _path, _ct, body) => {
        const action = bodyJSON(body).action
        actions.push(action)
        if (c.older && action === "activate" && actions.length === 1)
          return answer(409, `{"error":{"code":"conflict","message":"Enable the model before activating it."}}`)
        return answer(200, `{"state":"complete"}`)
      }
      const u = plainUI({ noAuth: true, catalog: cat, rootDir: installedRoot(cat, chat), call: wrap(call) })
      const w = await post(u, "/app/welcome/get", { modelId: chat }, { edit: sameSite })
      expect([c.name, actions]).toEqual([c.name, c.want])
      expect([c.name, w.headers.get("HX-Redirect")]).toEqual([c.name, "/app/chat?ready=1"])
    }
  })

  test("first-run confirmation applies only to the model named in the warning", async () => {
    const { cat, chat } = await chatModel()
    let installs = 0
    const u = plainUI({
      noAuth: true,
      catalog: cat,
      call: wrap((_p, method) => {
        if (method === "POST") installs++
        return answer(200, "{}")
      })
    })
    const submit = (anyway: string) => post(u, "/app/welcome/get", { modelId: chat, anyway }, { edit: sameSite })
    const warning = await submit("another-model")
    expect(installs).toBe(0)
    expect(warning.body).toContain('id="session-notice"')
    expect(warning.body).toContain(`name="anyway" value="${chat}"`)
    const accepted = await submit(chat)
    expect(installs).toBe(1)
    expect(accepted.headers.get("HX-Redirect")).toContain("/app/welcome/getting")
  })

  test("TestStripReadsTheHost", async () => {
    process.env.LOCALBASE_COMPUTER_NAME = ""
    const cat = await catalog()
    let reply = `{"host":{"name":"Attic Mac","nameSource":"setting","memory":{"total":{"bytes":68719476736,"source":"system"},"available":{"bytes":32212254720,"source":"system"},"pressure":"healthy","other":{"bytes":21474836480,"source":"derived"},"localBase":{"bytes":15032385536,"source":"mixed","runtimes":[]}},"activity":{"busy":true,"runs":{"active":1}}}}`
    const p: Principal = { kind: "browser-session", id: "u", name: "", permissions: ["models:read"] }
    const u = makeUI({
      signInEnabled: true,
      principal: () => Effect.succeed(p),
      catalog: cat,
      rootDir: tempDir(),
      call: wrap(() => answer(200, reply))
    }).ui
    const r = request("/app/strip")
    r.principal = p
    let strip = (await Effect.runPromise(u.memoryStrip(r))) ?? {}
    expect([strip.Host, strip.Word, strip.Free, strip.Source, strip.Known]).toEqual([
      "Attic Mac",
      "Busy",
      "30 GiB free",
      "Includes estimates",
      true
    ])
    const segments = (s: Record<string, unknown>) =>
      F.gaugeSegments(Number(s.Other), Number(s.Models), Number(s.Capacity))
    let got = segments(strip)
    expect([got[0]?.Kind, got[20]?.Kind]).toEqual(["other", "models"])
    reply = `{"host":{"name":null,"memory":{"total":{"bytes":null,"source":"unavailable"},"available":{"bytes":null,"source":"unavailable"},"pressure":null,"other":{"bytes":null,"source":"unavailable"},"localBase":{"bytes":0,"source":"none","runtimes":[]}},"activity":{"busy":false}}}`
    strip = (await Effect.runPromise(u.memoryStrip(r))) ?? {}
    expect([strip.Known, strip.Free, strip.Word]).toEqual([false, "Memory reading unavailable", "Ready"])
    got = segments(strip)
    expect(got[0]?.Kind).toBe("unknown")
  })

  test("TestForecast", async () => {
    const answers: Record<string, string> = {
      a: `{"admitted":true,"requestedBytes":4000000000}`,
      b: `{"admitted":false,"refusal":{"code":"insufficient_memory","permanent":false}}`,
      c: `{"admitted":false,"refusal":{"code":"model_too_large","permanent":true}}`
    }
    const call: APICall = (_p, _m, path) => {
      for (const [id, a] of Object.entries(answers))
        if (path.includes(`/models/${id}/admission?assumeInstalled=1`)) return answer(200, a)
      return answer(500, "")
    }
    const u = makeUI({ call: wrap(call) }).ui
    const rows = [
      row({ ID: "a", Fit: "tight" }),
      row({ ID: "b", Fit: "fits" }),
      row({ ID: "c", Fit: "fits" }),
      row({ ID: "d", Fit: "tight" }),
      row({ ID: "a", Fit: "fits", Installed: true })
    ]
    const got = await Effect.runPromise(withForecast(u, request(), rows))
    expect(got.map((g) => [g.Fit, g.Forecast])).toEqual([
      ["fits", true],
      ["close-others", true],
      ["wont-fit", true],
      ["tight", false],
      ["fits", false]
    ])
    expect(F.usesText(1 << 20)).toBe("Uses less than 0.1 GiB while running.")
  })

  test("TestComputerNameSave", async () => {
    let sent = ""
    const call: APICall = (_p, method, path, _ct, body) => {
      if (method === "PUT" && path === "/_localbase/computer-name") {
        sent = new TextDecoder().decode(body ?? new Uint8Array())
        return answer(200, `{"name":"Attic Mac","nameSource":"setting"}`)
      }
      return answer(200, `{"host":{"name":"Attic Mac","nameSource":"setting"}}`)
    }
    const u = makeUI({ noAuth: true, rootDir: tempDir(), call: wrap(call) })
    let w = await post(u, "/app/settings/computer-name", { name: " Attic Mac ", action: "save" }, { edit: sameSite })
    expect(sent).toBe(`{"name":"Attic Mac"}`)
    expect(w.body).toContain(`value="Attic Mac"`)
    expect(w.body).toContain("Saved.")
    w = await post(u, "/app/settings/computer-name", { name: "Attic Mac", action: "reset" }, { edit: sameSite })
    expect(sent).toBe(`{"name":""}`)
  })

  test("TestRunningListsEveryRuntime", async () => {
    const u = await shellUI(() =>
      answer(
        200,
        `{"host":{"memory":{"total":{"bytes":68719476736},"available":{"bytes":32212254720},"other":{"bytes":21474836480},"localBase":{"bytes":3221225472,"source":"mixed","runtimes":[
			{"runtime":"image","modelId":"dreamshaper-8-lcm","bytes":2147483648,"source":"measured"},
			{"runtime":"tts","modelId":"qwen3-tts-1.7b-base-q4_k_m","bytes":1073741824,"source":"planned"},
			{"runtime":"stt","modelId":null,"bytes":0,"source":"planned"}]}},
			"activity":{"busy":true,"image":{"inFlight":1,"queued":0},"tts":{"inFlight":0,"queued":0}}}}`
      )
    )
    const body = (await get(u, "/app/models/running")).body
    for (const want of [
      "DreamShaper 8 LCM",
      "Images · 2.0 GiB, measured",
      "Busy · 1 request",
      "Speech · 1.0 GiB, estimated",
      `id="unload-sheet-image"`,
      `id="unload-sheet-tts"`,
      `hx-post="/app/models/unload/dreamshaper-8-lcm"`,
      "Includes estimates",
      "3.0 GiB",
      "2 models are loaded.",
      "Working on: Images."
    ])
      expect(body).toContain(want)
    expect(body).not.toContain("unload-sheet-stt")
  })

  test("TestForecastIgnoresAGuess", async () => {
    const u = await shellUI(() =>
      answer(
        200,
        `{"admitted":false,"requestedBytes":21000000000,"demandSource":"estimated","refusal":{"code":"insufficient_memory","permanent":false}}`
      )
    )
    const got = await Effect.runPromise(
      withForecast(u.ui, request("/app/welcome/choose"), [row({ ID: "m", Fit: "fits" })])
    )
    expect([got[0]?.Forecast, got[0]?.Fit, got[0]?.UsesBytes]).toEqual([false, "fits", 0])
    // On screen: no figure, no fit words, and no claim of having looked at memory.
    for (const path of ["/app/welcome/choose", "/app/models/get"]) {
      const body = (await get(u, path)).body
      for (const not of [
        "Uses about",
        "Uses less",
        "Fits now",
        "Fits this computer",
        "fits this computer",
        "tight fit",
        "Fit unknown",
        "Based on memory",
        "based on memory"
      ])
        expect([path, not, body.includes(not)]).toEqual([path, not, false])
    }
  })

  test("TestRoughFigureDoesNotRefuse", async () => {
    let source = "estimated"
    const u = await shellUI((_p, _m, path) => {
      if (path.endsWith("/host"))
        return answer(
          200,
          `{"host":{"memory":{"total":{"bytes":68719476736},"available":{"bytes":32212254720},"localBase":{"bytes":0}}}}`
        )
      return answer(
        200,
        `{"admitted":false,"requestedBytes":85899345920,"demandSource":"${source}","refusal":{"code":"model_too_large","permanent":true}}`
      )
    })
    const one = async (): Promise<CatalogRow> => {
      const got = await Effect.runPromise(
        withForecast(u.ui, request("/app/welcome/choose"), [
          row({ ID: "m", Name: "Big", Fit: "wont-fit", UsesBytes: 85899345920, DownloadBytes: 9 })
        ])
      )
      if (got[0] === undefined) throw new Error("no row")
      return got[0]
    }
    const exec = (page: string, name: string, data: unknown): string => {
      const res = u.ui.page(page)?.execute(name, data)
      if (res === undefined || !res.ok) throw new Error(`${page} ${name}: ${res === undefined ? "no page" : res.error}`)
      return res.out
    }
    const draw = (c: CatalogRow): [string, string] => [
      exec("welcome", "welcome-choose", { Choices: chooseFrom([c], 100), CanManage: true }),
      exec("get", "catalog-row", {
        ID: c.ID,
        Name: c.Name,
        Initial: "B",
        Task: "Chat",
        DownloadBytes: c.DownloadBytes,
        Fit: c.Fit,
        Forecast: c.Forecast,
        MayNotFit: c.MayNotFit,
        CanManage: true
      })
    ]
    const rough = await one()
    expect(rough.MayNotFit).toBe("May not fit: about 80.0 GiB needed, this computer has 30.0 GiB free")
    let [choose, getRow] = draw(rough)
    expect(choose).not.toContain("disabled")
    expect(choose).not.toContain("choice-off")
    expect(choose).toContain(rough.MayNotFit)
    const confirm = exec("welcome", "welcome-choose", {
      Choices: chooseFrom([rough], 100),
      Picked: rough,
      Confirm: rough,
      CanManage: true
    })
    expect(confirm).toContain('name="anyway" value="m"')
    expect(confirm).toContain('data-confirm-model="m"')
    expect(confirm).not.toContain("Selected to keep")
    expect(F.mayNotFitDetail(rough.MayNotFit)).toBe("About 80.0 GiB needed, this computer has 30.0 GiB free.")
    expect(getRow).not.toContain(">Why?<")
    expect(getRow).toContain("Download anyway")
    expect(getRow).toContain("may refuse to load")
    source = "derived"
    const real = await one()
    expect([real.MayNotFit, real.Forecast]).toEqual(["", true])
    ;[choose, getRow] = draw(real)
    expect(choose).toContain("disabled")
    expect(choose).toContain("Too big for this computer")
    expect(getRow).toContain(">Why?<")
  })

  test("TestSearchRecommendationKeepsARoughNo", () => {
    const only = [{ path: "big.gguf", sizeBytes: 9, quant: "Q4_K_M", verdict: "wont-fit" }]
    expect(F.recommendedChoice(only)).toBe(0)
    const both = [...only, { path: "small.gguf", sizeBytes: 5, quant: "Q4_K_M", verdict: "fits" }]
    expect(F.recommendedChoice(both)).toBe(1)
    expect(FIT_LABELS["wont-fit"]).toBe("May not fit")
  })

  test("TestStripWhileSettling", () => {
    expect(F.stripWord("", "critical", true, false)).toEqual(["Memory just freed, ready in a few seconds", "settling"])
    expect(F.stripWord("", "critical", false, false)).toEqual(["Not enough memory", "short"])
    expect(F.stripWord("starting", "critical", true, false)[0]).toBe("Getting the model ready")
  })
})
