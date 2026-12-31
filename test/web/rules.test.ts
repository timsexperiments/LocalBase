// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the pages work out for themselves: which download to suggest, what fits, how memory is drawn. */
import { describe, expect, test } from "bun:test"
import * as F from "../../src/web/funcs.ts"
import { Req } from "../../src/web/http.ts"
import { decodeRun } from "../../src/web/labruns.ts"
import { languageName, segment as transcriptSegment } from "../../src/web/labtranscript.ts"
import type { CatalogRow } from "../../src/web/models.ts"
import { roomFor, roomWords } from "../../src/web/room.ts"
import { chooseFrom, installFailure, paceLeft, withLiveState } from "../../src/web/welcome.ts"
import { controller, run, StepHost } from "../runtime/llmtest.ts"
import { openApp, person } from "./harness.ts"

const row = (ID: string, rest: Partial<CatalogRow> = {}): CatalogRow => ({
  ID,
  Name: ID,
  Initial: "",
  Task: "Chat",
  SizeBytes: rest.DownloadBytes ?? 0,
  DownloadBytes: 0,
  UsesBytes: 0,
  FreeFirstBytes: 0,
  Room: "",
  Fit: "",
  Forecast: false,
  MayNotFit: "",
  ExceedsGpu: false,
  Doubt: "",
  Installed: false,
  Installing: false,
  EditsPictures: false,
  ReadsPictures: false,
  Outdoes: [],
  CanManage: false,
  ...rest
})

describe("the suggested download", () => {
  const file = (quant: string, verdict = "fits", path = `m-${quant}.gguf`): F.DownloadChoice => ({
    path,
    sizeBytes: Number(/\d+/.exec(quant)?.[0] ?? 16),
    quant: quant === "" ? undefined : quant,
    verdict
  })

  test.each<[string, Array<F.DownloadChoice>, string | undefined]>([
    ["Q4_K_M first", [file("Q2_K"), file("Q4_0"), file("Q4_K_M"), file("Q8_0")], "m-Q4_K_M.gguf"],
    ["UD-Q4_K_XL next", [file("Q5_K_M"), file("UD-Q4_K_XL"), file("Q4_K_M", "")], "m-UD-Q4_K_XL.gguf"],
    ["a file that fits before a tight Q4", [file("Q4_K_M", "tight"), file("Q8_0")], "m-Q8_0.gguf"],
    ["the only file, even if a rough figure says no", [file("Q4_K_M", "wont-fit")], "m-Q4_K_M.gguf"],
    ["no very low-bit file", [file("IQ2_XS"), file("Q2_K"), file("TQ1_0"), file("UD-IQ2_M")], undefined],
    ["no projector", [file("F16", "fits", "mmproj-F16.gguf"), file("Q8_0", "tight")], "m-Q8_0.gguf"],
    ["nothing of unknown quantization", [file("")], undefined]
  ])("is %s", (_, choices, want) => {
    expect(choices[F.recommendedChoice(choices)]?.path).toBe(want)
  })

  test("leads the list, and the rest go by size", () => {
    const choices = [file("Q8_0"), file("Q2_K"), file("Q4_K_M")]
    expect(F.orderedChoices(choices)).toEqual([2, 1, 0])
  })

  const model = (rest: Partial<F.CatalogIdentity>): F.CatalogIdentity => ({
    ID: "small",
    Name: "Qwen3.5",
    DisplayName: "Qwen3.5 4B",
    Source: "https://huggingface.co/bartowski/Qwen_Qwen3.5-4B-GGUF",
    QualificationState: "qualified",
    Trust: "",
    ...rest
  })
  test.each([
    ["its source", "bartowski/Qwen_Qwen3.5-4B-GGUF", {}, true],
    ["its name, whoever packed it", "someone/Qwen3.5-4B-Q4_K_M", {}, true],
    ["another size", "someone/Qwen3.5-14B-GGUF", {}, false],
    ["a variant", "someone/Qwen3.5-4B-abliterated-GGUF", {}, false],
    ["an unqualified model", "bartowski/Qwen_Qwen3.5-4B-GGUF", { QualificationState: "community" }, false],
    ["an untrusted model", "bartowski/Qwen_Qwen3.5-4B-GGUF", { Trust: "community" }, false]
  ])("a repository is the catalog's by %s: %s", (_, repo, rest, want) => {
    expect(F.qualifiedCatalogMatch(repo, [model(rest)])).toBe(want ? 0 : -1)
  })
})

describe("first run", () => {
  const big = row("big", { DownloadBytes: 20e9, Fit: "fits" })
  const huge = row("huge", { DownloadBytes: 1e9, Fit: "wont-fit" })
  const small = row("small", { DownloadBytes: 3e9, Fit: "tight" })
  const rough = row("rough", { DownloadBytes: 1e9, Fit: "wont-fit", MayNotFit: "May not fit", Doubt: "May not fit" })
  const doubtful = row("doubtful", { DownloadBytes: 1e9, Fit: "unlikely" })
  const here = row("here", { DownloadBytes: 4e9, Fit: "fits", Installed: true })

  const plain = row("plain", { DownloadBytes: 3e9, Fit: "fits", Room: "now" })
  const sees = row("sees", { DownloadBytes: 4e9, Fit: "fits", Room: "now", Outdoes: ["plain"] })
  test.each<[string, Array<CatalogRow>, number, string | undefined]>([
    ["the one that does more with the same weights", [plain, sees], 100e9, "sees"],
    ["the plain one when only that has room now", [plain, { ...sees, Room: "close-others" }], 100e9, "plain"],
    ["the plain one when only that fits the disk", [plain, sees], 35e8, "plain"],
    ["the plain one when it is here", [{ ...plain, Installed: true }, sees], 100e9, "plain"],
    ["the smallest that fits", [big, huge, small], 100e9, "small"],
    ["one already here", [big, small, here], 100e9, "here"],
    ["one a rough figure doubts, only when nothing fits", [huge, rough], 100e9, "rough"],
    ["one that fits over a doubted one", [rough, small], 100e9, "small"],
    ["one that is unlikely to load, only when nothing fits", [huge, doubtful], 100e9, "doubtful"],
    ["one that fits over an unlikely one", [doubtful, small], 100e9, "small"],
    ["nothing without the disk space", [big, small], 9e8, undefined]
  ])("picks %s", (_, rows, disk, want) => {
    expect(chooseFrom(rows, disk).find((c) => c.Pick)?.ID).toBe(want)
  })

  const now = { Fit: "fits", Room: "now" } as const
  const later = { Fit: "fits", Room: "close-others" } as const
  test.each<[string, Array<CatalogRow>, Array<string>]>([
    [
      "the largest the computer can hold",
      [row("s", { DownloadBytes: 3e9, ...now }), row("l", { DownloadBytes: 2e10, ...later })],
      ["s quick", "l best"]
    ],
    [
      "the same one",
      [row("x", { DownloadBytes: 9e9, Fit: "wont-fit", Room: "never" }), row("s", { DownloadBytes: 3e9, ...now })],
      ["s quick best", "x"]
    ],
    [
      "none with the reserve in the way",
      [row("s", { DownloadBytes: 3e9, ...now }), row("l", { DownloadBytes: 2e10, Fit: "tight", Room: "never" })],
      ["s quick best", "l"]
    ],
    ["none that was not asked about", [small, big], ["small quick", "big"]]
  ])("the best for this computer is %s, after quick start", (_, rows, want) => {
    const marks = chooseFrom(rows, 100e9).map((c) => c.ID + (c.Quick ? " quick" : "") + (c.Best ? " best" : ""))
    expect(marks).toEqual(want)
  })

  test("estimates time left from the measured speed, once there is enough of it", () => {
    const marks = new Map<string, { at: number; bytes: number }>()
    const left = (seconds: number, bytes: number) => paceLeft(marks, "m", seconds * 1000, bytes, 3e9)
    const unknown = "How long this takes depends on your connection."
    expect([left(0, 0), left(10, 2e8), left(20, 4e8)]).toEqual([unknown, unknown, "About 3 minutes left."])
  })

  test.each([
    ["Installation failed.", 1e9, "enough disk space"],
    ["Installation failed.", 9e9, "usually the connection"],
    ["Interrupted when the gateway stopped.", 9e9, "pick up"]
  ])("a download that stopped with %p and %d bytes free", (detail, free, want) => {
    expect(installFailure(detail, 3e9, free)).toContain(want)
  })

  test("a file that could not be checked is not blamed on the disk space or the connection", () => {
    expect(installFailure("Could not check m.gguf.", 3e9, 0, "check_failed")).toBe("Could not check m.gguf.")
  })
})

describe("forecasts", () => {
  const request = () => new Req({ method: "GET", url: "/", host: "127.0.0.1", headers: new Headers() })
  const refused = (demandSource: string, permanent: boolean) => ({
    admitted: false,
    requestedBytes: 80 * F.GIB,
    demandSource,
    refusal: { code: permanent ? "model_too_large" : "insufficient_memory", permanent }
  })
  const host = { host: { memory: { total: { bytes: 64 * F.GIB }, available: { bytes: 30 * F.GIB } } } }

  test.each<[string, object, Partial<CatalogRow>, Partial<CatalogRow>]>([
    ["admitted", { admitted: true, requestedBytes: 4e9 }, { Fit: "tight" }, { Fit: "fits", Forecast: true }],
    ["refused for now", refused("derived", false), { Fit: "fits" }, { Fit: "close-others", Forecast: true }],
    ["refused for good", refused("derived", true), { Fit: "fits" }, { Fit: "wont-fit", MayNotFit: "", Forecast: true }],
    ["not answered", [500, ""], { Fit: "tight" }, { Fit: "tight", Forecast: false }],
    [
      "already here",
      refused("derived", true),
      { Fit: "fits", Installed: true },
      { Fit: "fits", Room: "never", Forecast: false }
    ],
    [
      "refused for now, that needs nearly all memory",
      refused("derived", false),
      { Fit: "unlikely" },
      { Fit: "unlikely", Room: "unlikely", Doubt: "It needs nearly all of this computer’s memory." }
    ],
    [
      "admitted, that the graphics card can't hold",
      { admitted: true, requestedBytes: 4e9 },
      { Fit: "unlikely", ExceedsGpu: true },
      { Fit: "unlikely", Room: "over-gpu", Doubt: "It needs more than this graphics card’s memory." }
    ],
    [
      "refused on a guess",
      refused("estimated", false),
      { Fit: "fits" },
      { Fit: "close-others", Room: "close-others", Forecast: false, UsesBytes: 0 }
    ],
    [
      "refused for good on a guess",
      refused("estimated", true),
      { Fit: "wont-fit", UsesBytes: 80 * F.GIB },
      {
        Fit: "wont-fit",
        Room: "never",
        MayNotFit: "By a guess from its size it needs about 80.0 GiB, and this computer has 64.0 GiB."
      }
    ]
  ])("a model %s", async (_, admission, before, after) => {
    const { ui } = openApp({ api: { "/_localbase/models/m/admission": admission, "/_localbase/host": host } })
    const [got] = await run(withLiveState(ui, request(), [row("m", before)]))
    expect(got).toMatchObject(after)
  })
})

describe("room", () => {
  // 64 GiB in all, 12 of them free.
  const memory = controller(new StepHost(12))
  test.each<[string, number, string, string?]>([
    ["llm", 2, "Fits now"],
    ["llm", 20, "Close other apps first"],
    ["image", 20, "Close other apps first"],
    ["llm", 0, ""],
    ["llm", 20, "Too big", "wont-fit"],
    ["llm", 20, "Needs nearly all of this computer’s memory", "unlikely"],
    ["llm", 2, "Fits now", "unlikely"]
  ])("%s asking for %d GiB: %s", async (...[kind, gib, want, verdict]) => {
    const need = { Verdict: verdict ?? "tight", GPUMemoryGB: 0, FreeNeededGB: gib && gib + 9.6, ExceedsGpu: false }
    expect(roomWords(await run(roomFor(openApp({ memory }).ui, kind, need)))).toBe(want)
  })

  test("nothing is too big with the memory check off", async () => {
    const { ui } = openApp({ memory: controller(new StepHost(12), false, true) })
    expect(
      await run(roomFor(ui, "llm", { Verdict: "wont-fit", GPUMemoryGB: 0, FreeNeededGB: 90, ExceedsGpu: false }))
    ).toBe("now")
  })

  // The same computer with a GPU of its own: 12 GiB in all, 6 of them free.
  const separate = new StepHost(12)
  separate.topology = () => ({ unified: false, systemCapacity: 64 * F.GIB, gpuWorkingSetBytes: 0 })
  const gpu = { freeBytes: 6 * F.GIB }
  test.each([
    ["image", 2, 5, "Fits now"],
    ["image", 2, 8, "Close other apps first"],
    ["stt", 2, 0, "Fits now"],
    ["image", 2, 14, "Needs more than this graphics card’s memory"],
    ["image", 90, 14, "Too big"],
    ["llm", 2, 14, "Fits now"],
    ["llm", 7, 7, "Close other apps first"],
    ["llm", 90, 90, "Too big"]
  ])("%s asking for %d GiB, and %d of a separate GPU: %s", async (kind, gib, GPUMemoryGB, want) => {
    const { ui } = openApp({ memory: controller(separate) })
    const need = { Verdict: "", GPUMemoryGB, FreeNeededGB: gib + 9.6, ExceedsGpu: kind === "image" && GPUMemoryGB > 11 }
    expect(roomWords(await run(roomFor(ui, kind, need, gpu)))).toBe(want)
  })
})

describe("memory", () => {
  const kinds = (other: number, models: number, total = 64) =>
    F.gaugeSegments(other * F.GIB, models * F.GIB, total * F.GIB).reduce<Record<string, number>>(
      (n, { Kind }) => ({ ...n, [Kind]: (n[Kind] ?? 0) + 1 }),
      {}
    )

  test.each([
    ["in proportion", 37, 3, 64, { other: 28, models: 2, free: 18 }],
    ["with a sliver for a model too small to fill one", 0, 0.2, 64, { sliver: 1, free: 47 }],
    ["full", 64, 0, 64, { other: 48 }],
    ["as unknown without a reading", -1, 0, 64, { unknown: 48 }],
    ["as unknown without a total", 0, 0, 0, { unknown: 48 }]
  ])("the gauge draws it %s", (_, other, models, total, want) => {
    expect(kinds(other, models, total)).toEqual(want)
  })

  test.each([
    [64, 30, 4.5],
    [64, 60, 12],
    [64, 0, 0],
    [16, 4, 80]
  ])("of %d GiB with %d free and %d in models adds up", (total, available, models) => {
    const parts = F.memoryRows(total * F.GIB, available * F.GIB, models * F.GIB)
    expect(Math.min(...parts)).toBeGreaterThanOrEqual(0)
    expect(parts.reduce((a, b) => a + b)).toBe(total * F.GIB)
  })

  test.each([
    ["idle", "healthy", false, false, "Ready"],
    ["running", "constrained", false, true, "Busy"],
    ["running", "constrained", false, false, "Memory is tight"],
    ["starting", "critical", true, true, "Getting the model ready"],
    ["running", "critical", false, true, "Not enough memory"],
    ["", "critical", true, false, "Memory just freed, ready in a few seconds"]
  ])("a %s model under %s pressure, just freed %p, busy %p: %s", (state, pressure, freed, busy, word) => {
    expect(F.stripWord(state, pressure, freed, busy)[0]).toBe(word)
  })

  test("only a model that is loading looks like one: a busy one has nothing to wait for", () => {
    expect(F.stripWord("running", "healthy", false, true)).toEqual(["Busy", "busy"])
    expect(F.stripWord("starting", "healthy", false, true)[1]).toBe("load")
  })
})

test.each([
  [5, "0:05", "5 seconds"],
  [61.9, "1:01", "1 minute 1 second"],
  [3725, "1:02:05", "62 minutes 5 seconds"]
])("%d seconds into a recording is shown as %s and read out as %s", (at, stamp, spoken) => {
  const segment = transcriptSegment(at, at, "")
  expect([segment.Stamp(), segment.Spoken()]).toEqual([stamp, spoken])
})

test.each([
  ["EN", "English"],
  ["german", "German"],
  ["welsh", "Welsh"],
  ["myanmar", "Burmese"],
  ["nynorsk", "Norwegian Nynorsk"],
  ["klingon", "Klingon"],
  [" ", ""]
])("the language %p is called %p", (code, name) => expect(languageName(code)).toBe(name))

test.each([
  ["A paper boat, on a rainy street.", undefined, "A paper boat, on a rainy street.png"],
  ["../../etc/pass\u202Ewd\n<x>", undefined, "etc pass wd x.png"],
  ["二つの船", 2, "二つの船 2.png"],
  ["word ".repeat(40), undefined, `${"word ".repeat(12).trim()}.png`],
  ["…", undefined, "picture.png"],
  ["NUL", undefined, "picture.png"],
  ["\uD800", undefined, "picture.png"]
])("a file made from %p is saved under a safe name", (caption, n, name) => {
  expect(F.fileName(caption, "picture", "png", n)).toBe(name)
})

test("a download's name is safe in its header, in any script", () => {
  expect(F.attachment('a "b" é (1).txt')).toBe(
    `attachment; filename="a _b_ _ (1).txt"; filename*=UTF-8''a%20%22b%22%20%C3%A9%20%281%29.txt`
  )
})

test("a person's storage key tells people apart without saying who they are", () => {
  const key = (id: string) => F.personKey({ ...person([]), id })
  expect(key("alice@example.com")).toBe(key("alice@example.com"))
  expect(key("alice@example.com")).not.toBe(key("bob@example.com"))
  expect(key("alice@example.com")).not.toContain("alice")
})

test.each([
  ["model_unloading", "model_unloading"],
  [400, "400"],
  [true, ""],
  [{ a: 1 }, ""],
  [null, ""]
])("a run's error code %p is read as %p", (code, want) => {
  expect(decodeRun({ id: "r", error: { code, message: "m" } })?.Error).toMatchObject({ Code: want, Message: "m" })
})
