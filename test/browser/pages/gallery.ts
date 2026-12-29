// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A picture of every page and of the states a page can be in, for a person to look at. Each state is
 * also checked for accessibility violations and for overflow on the narrowest phone.
 */
import { Effect } from "effect"
import { mkdirSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { loadWithFormer } from "../../catalog/former.ts"
import { CHAT } from "../gateway.ts"
import { type Hub, startHub } from "../hub.ts"
import { FINDINGS, type Lab, PASSED } from "../lab.ts"
import { docx, oldContainer, xlsx } from "../offices.ts"
import { shiftJisPdf, textPdf } from "../pdfs.ts"
import { wav } from "../wav.ts"
import { overflow } from "./inPage.ts"
import {
  chooseOwnPicture,
  click,
  fill,
  IS_SENDING,
  makeInStudio,
  makePicture,
  openNewChat,
  replyIncludes,
  sendMessage,
  type Setting
} from "./journey.ts"
import { newLoginLink } from "./journeys.ts"
import { Ledger, type Matrix } from "./ledger.ts"
import { PageChecks } from "./matrix.ts"
import { attached, chooser, ERRORS } from "./pdfJourneys.ts"
import { withPeople } from "./people.ts"
import { ask, paste } from "./searchJourneys.ts"
import { openBrowser, type Tab } from "./tab.ts"

interface Scene extends Pick<Setting, "gateway" | "tab" | "dir"> {
  readonly hub: Hub
}

interface State {
  readonly name: string
  readonly arrange: (scene: Scene) => Promise<unknown>
}

const NARROWEST = 320

/** Leaves part of the running download on disk, since the hub's proxy never sends any of it. */
const leavePartial = async ({ gateway, tab }: Scene) => {
  const id = await tab.evaluate(`document.querySelector("[id^=download-act-]").id.slice("download-act-".length)`)
  const model = (await Effect.runPromise(loadWithFormer())).byId(String(id))!
  const models = join(gateway.root, "models", model.kind)
  const { filename, expectedSizeBytes } = model.artifacts[0]!
  mkdirSync(models, { recursive: true, mode: 0o700 })
  writeFileSync(join(models, `${filename}.partial`), "", { mode: 0o600 })
  truncateSync(join(models, `${filename}.partial`), Math.floor(expectedSizeBytes / 3))
}

/** A change of theme fades each color, and a picture taken during that shows neither theme. */
const END_TRANSITIONS = `for (const animation of document.getAnimations()) if (animation instanceof CSSTransition) animation.finish()`

const at = (path: string) => (scene: Scene) => scene.tab.open(path)

const showing = (path: string, opener: string) => async (scene: Scene) => {
  await scene.tab.open(path)
  await scene.tab.evaluate(click(opener))
  await scene.tab.until("what it opens", `!!document.querySelector("dialog[open]")`)
}

const LONG_REPLY = `Here is a short plan.

## Before you go

1. Check the tide table, because the path floods **twice a day**.
2. Pack for rain.
   - A coat
   - Dry socks

> The harbor office opens at 08:00.

\`\`\`ts
const crossings = tides.filter((tide) => tide.height < 1.2 && tide.time.getHours() > 6).map((tide) => tide.time.toISOString())
\`\`\`

| Day | Low tide | Walk time | Where to stop for lunch |
| --- | --- | --- | --- |
| Friday | 09:40 | 50 minutes | The boathouse |
| Saturday | 10:25 | 55 minutes | A bench above the slipway |

Read more at https://example.com/${"a-very-long-path/".repeat(8)} and use \`tides.next()\` for the next one.`

const reply = async (tab: Tab, message: string, ending: string) => {
  await sendMessage(tab, message)
  await tab.until("the reply", `(${replyIncludes(ending)}) && !(${IS_SENDING})`, 30_000)
}

const attach = async ({ tab, dir }: Scene) => {
  const names = ["harbor-notes.md", "a-rather-long-name-for-a-spreadsheet-of-tides.csv"]
  for (const name of names) await Bun.write(join(dir, name), "time,height\n09:40,1.1\n")
  await openNewChat(tab)
  for (const name of names) await tab.chooseFile("[data-attach-input]", join(dir, name))
  await tab.evaluate(fill("#chat-input", "What do these say about Saturday morning?"))
}

const partlyScanned = textPdf(["The path floods twice a day.", null, "The harbor office opens at eight."])

const attachPdf = async ({ tab, dir }: Scene) => {
  await openNewChat(tab)
  await chooser(tab, dir, "[data-attach-input]")("harbor-guide.pdf", partlyScanned)
  await tab.until("the PDF", attached("harbor-guide.pdf"))
}

/** Its page waits for the character maps, which never come. */
const readingPdf = async ({ tab, dir }: Scene, path: string, input: string, where: string) => {
  await tab.open(path)
  await tab.intercept("*/vendor/pdfjs-cmaps*", () => new Promise<undefined>(() => {}))
  await chooser(tab, dir, input)("a-rather-long-name-for-a-tax-form.pdf", shiftJisPdf())
  await tab.until("the page being read", `document.querySelector("${where}").textContent.includes("page 1 of 1")`)
}

const askForPassword = async ({ tab, dir }: Scene) => {
  await openNewChat(tab)
  const locked = textPdf(["Locked"], { password: "tr0mbone" })
  await chooser(tab, dir, "[data-attach-input]")("harbor-accounts.pdf", locked)
  await tab.until("the question", `!!document.querySelector("dialog[open] #document-password")`)
}

const searchPdf = async ({ tab, dir }: Scene) => {
  await tab.open("/app/studio/search")
  await chooser(tab, dir, "[data-text-file]")("harbor-guide.pdf", partlyScanned)
  await tab.until("the text to be read", `/2 passages/.test(document.querySelector("[data-text-chip]").textContent)`)
  await ask(tab, "When does the office open?")
}

const timetable = xlsx([
  {
    name: "Timetable",
    data: [
      ["Ferry", "Leaves", "Seats"],
      ["Osprey", "08:15 from the north pier", 48],
      ["Heron", "09:40 from the harbor", 120]
    ]
  },
  { name: "Fares 2027", state: "hidden", data: [["Adult", 7.5]] }
])

const attachOffice = async ({ tab, dir }: Scene) => {
  await openNewChat(tab)
  const choose = chooser(tab, dir, "[data-attach-input]")
  await choose("harbor-rules.docx", docx("The path floods twice a day."))
  await tab.until("the document", attached("harbor-rules.docx"))
  await choose("ferry-timetable.xlsx", timetable)
  await tab.until("the workbook", attached("ferry-timetable.xlsx"))
}

const refuseOffice = async ({ tab, dir }: Scene) => {
  await openNewChat(tab)
  await chooser(tab, dir, "[data-attach-input]")("harbor-accounts.xlsx", oldContainer("EncryptedPackage"))
  await tab.until("the refusal", `${ERRORS}.includes("protected")`)
}

const searchOffice = async ({ tab, dir }: Scene) => {
  await tab.open("/app/studio/search")
  await chooser(tab, dir, "[data-text-file]")("ferry-timetable.xlsx", timetable)
  await tab.until("the text to be read", `/2 passages/.test(document.querySelector("[data-text-chip]").textContent)`)
  await ask(tab, "When does the Osprey leave the north pier?")
}

const decide = async ({ tab }: Scene) => {
  await tab.open("/app/studio/decisions")
  await tab.evaluate(click("[data-open-sheet=decide-template]"))
  await tab.evaluate(click(`#decide-template [data-template="route"]`))
  await tab.evaluate(fill("#decide-situation", "A parcel never arrived"))
  await tab.evaluate(click("#decide button[type=submit]"))
  await tab.until("the answer", `!!document.querySelector("[data-result] .decide-verdict")`)
}

const transcribe = async ({ tab, dir }: Scene) => {
  const file = join(dir, "speech.wav")
  await Bun.write(file, wav(4))
  await tab.open("/app/studio/transcribe")
  await tab.chooseFile("[data-audio-input]", file)
  await tab.until("the transcript", `!!document.querySelector("#lab-items [data-transcript]")`, 30_000)
}

const addVoice = async ({ tab, dir }: Scene) => {
  const file = join(dir, "voice.wav")
  await Bun.write(file, wav(5))
  await tab.open("/app/voices")
  await tab.evaluate(click("[data-open-sheet=voice-add]"))
  await tab.chooseFile("#voice-add input[type=file]", file)
  await tab.until(
    "the recording to be read",
    `/^Ready/.test(document.querySelector("#voice-add [data-audio-status]").textContent)`
  )
  await tab.evaluate(`(() => {
    const form = document.querySelector("#voice-add form");
    form.name.value = "Night watch";
    form.consent.checked = true;
    form.querySelector("button[type=submit]").click();
  })()`)
  await tab.until("the voice", `document.querySelector("#voice-list").textContent.includes("Night watch")`)
}

const searchPassages = async ({ tab }: Scene) => {
  await tab.open("/app/studio/search")
  await paste(tab, "The harbor closes at dusk.\n\nBring a coat for the crossing.\n\nThe boathouse serves lunch.")
  await tab.until("the text to be read", `/3 passages/.test(document.querySelector("[data-text-chip]").textContent)`)
  await ask(tab, "When does the harbor close?")
}

const checkImport = async ({ tab }: Scene) => {
  await tab.open("/app/models/import")
  await tab.evaluate(
    `${fill("[name=source]", "example-lab/lantern-3b-gguf")}; ${fill("[name=file]", "model-Q4_K_M.gguf")}`
  )
  await tab.evaluate(click("#main form button[type=submit]"))
  await tab.until("the plan", `!!document.querySelector("#import-plan form, #import-plan [role=alert]")`)
}

const UNINSTALLED = "z-image-turbo-q4_0"

const INSTALLED: ReadonlyArray<State> = [
  { name: "chat-empty", arrange: ({ tab }) => openNewChat(tab) },
  {
    name: "chat-long",
    arrange: async ({ tab }) => {
      await openNewChat(tab)
      await reply(tab, `fake:reply ${LONG_REPLY}`, "for the next one")
    }
  },
  { name: "chat-long-top", arrange: ({ tab }) => tab.evaluate(`document.querySelector("#chat-log").scrollTo(0, 0)`) },
  { name: "chat-drawer", arrange: ({ tab }) => tab.evaluate(click("[data-open-drawer]")) },
  {
    name: "chat-menu",
    arrange: async ({ tab }) => {
      await openNewChat(tab)
      await reply(tab, "fake:reply Low tide is at noon.", "noon.")
      await tab.evaluate(click("[aria-label='Try again for this reply']"))
      await tab.until("a second version", `!!document.querySelector(".versions") && !(${IS_SENDING})`)
      await tab.evaluate(click("[data-chat-menu]"))
      await tab.until("the menu", `!!document.querySelector("dialog[open]")`)
    }
  },
  { name: "chat-versions", arrange: ({ tab }) => tab.evaluate(click("[data-close-options]")) },
  { name: "find", arrange: showing("/app/chat", "[data-open-finder]") },
  { name: "chat-models", arrange: showing("/app/chat", "[data-open-picker]") },
  { name: "chat-generation", arrange: showing("/app/chat", "#composer [data-open-generation]") },
  { name: "chat-attachments", arrange: attach },
  { name: "chat-pdf-partly", arrange: attachPdf },
  {
    name: "chat-pdf-reading",
    arrange: (scene) => readingPdf(scene, "/app/chat?new=1", "[data-attach-input]", "[data-composer-note]")
  },
  { name: "chat-pdf-password", arrange: askForPassword },
  { name: "chat-office", arrange: attachOffice },
  { name: "chat-office-refused", arrange: refuseOffice },
  {
    name: "chat-streaming",
    arrange: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:slow 900")
      await tab.until("the reply to start", replyIncludes("w3 "))
    }
  },
  { name: "elsewhere-while-streaming", arrange: at("/app/models") },
  {
    name: "chat-interrupted",
    arrange: async ({ tab, gateway }) => {
      await gateway.killBackends("llama-server")
      await openNewChat(tab)
      await sendMessage(tab, "fake:slow 900")
      await tab.until("the reply to start", replyIncludes("w3 "))
      await gateway.killBackends("llama-server")
      await tab.until("the reply to end", `!(${IS_SENDING})`)
    }
  },
  {
    name: "running-loaded",
    arrange: async ({ tab }) => {
      await openNewChat(tab)
      await reply(tab, "fake:reply Loaded.", "Loaded.")
      await tab.open("/app/models/running")
    }
  },
  { name: "running-free", arrange: ({ tab }) => tab.evaluate(click("#running-live [data-open-sheet]")) },
  { name: "more", arrange: showing("/app/settings", "[data-open-sheet=more-sheet]") },
  { name: "image-made", arrange: ({ tab }) => makePicture(tab, "A paper boat on a dark lake, seen from the shore") },
  { name: "image-viewer", arrange: ({ tab }) => tab.evaluate(click("#lab-items .image-open")) },
  { name: "image-shape", arrange: showing("/app/studio/image", "[data-open-sheet=image-shape]") },
  {
    name: "image-own",
    arrange: async ({ tab }) => {
      await chooseOwnPicture(tab)
      await tab.evaluate(fill("#lab-prompt", "The same street in the snow, at dusk"))
    }
  },
  {
    name: "video-start",
    arrange: async ({ tab }) => {
      await tab.open("/app/studio/video")
      await tab.evaluate(`${click("[data-open-sheet=video-start]")}; ${click("[data-video-use]")}`)
      await tab.until("the starting picture", `!document.querySelector("[data-video-start]").hidden`)
    }
  },
  { name: "video-more", arrange: showing("/app/studio/video", "[data-open-sheet=lab-more]") },
  { name: "image-more", arrange: showing("/app/studio/image", "[data-open-sheet=lab-more]") },
  {
    name: "image-making",
    arrange: async ({ tab }) => {
      await makeInStudio(tab, "image", "fake:slow-image a lighthouse")
      await tab.until("the picture to start", `/Stop/.test(document.querySelector("#lab-items > li")?.textContent)`)
    }
  },
  {
    name: "image-failed",
    arrange: async ({ tab, gateway }) => {
      await makeInStudio(tab, "image", "fake:slow-image a harbor at night")
      await tab.until(
        "the picture to be drawn",
        `/harbor/.test(document.querySelector("#lab-items > li")?.textContent)`
      )
      await Bun.sleep(500)
      await gateway.killBackends("sd-server")
      await tab.until("the failure", `!!document.querySelector("#lab-items .text-danger")`, 30_000)
    }
  },
  {
    name: "speech-made",
    arrange: async ({ tab }) => {
      await makeInStudio(tab, "speech", "Good morning. The harbor is quiet today.")
      await tab.until("the player", `!!document.querySelector("#lab-items [data-speech-player] audio[src]")`, 60_000)
    }
  },
  {
    name: "speech-cut",
    arrange: async ({ tab }) => {
      await makeInStudio(tab, "speech", "fake:cut Good evening.")
      await tab.until("the warning", `!!document.querySelector("#lab-items [role=alert]")`, 60_000)
    }
  },
  { name: "speech-voice", arrange: showing("/app/studio/speech", "[data-open-sheet=lab-voice]") },
  { name: "transcribe-made", arrange: transcribe },
  {
    name: "transcribe-correct",
    arrange: async ({ tab }) => {
      await tab.evaluate(click("#lab-items [aria-label='Correct the words']"))
      await tab.until("the lines", `!!document.querySelector("#lab-items textarea")`)
      await Bun.sleep(500) // the moved player draws its controls again
    }
  },
  { name: "transcribe-languages", arrange: showing("/app/studio/transcribe", "[data-open-sheet=lab-language]") },
  { name: "transcribe-words", arrange: showing("/app/studio/transcribe", "[data-open-sheet=lab-words]") },
  { name: "decisions-answer", arrange: decide },
  { name: "search-results", arrange: searchPassages },
  { name: "search-pdf", arrange: searchPdf },
  { name: "search-office", arrange: searchOffice },
  {
    name: "search-pdf-reading",
    arrange: (scene) => readingPdf(scene, "/app/studio/search", "[data-text-file]", "[data-reading]")
  },
  { name: "studio-recent", arrange: at("/app/studio") },
  { name: "voices-one", arrange: addVoice },
  { name: "voices-options", arrange: ({ tab }) => tab.evaluate(click("#voice-list [data-open-sheet^='voice-']")) },
  { name: "voices-add", arrange: showing("/app/voices", "[data-open-sheet=voice-add]") },
  {
    name: "voices-recording",
    arrange: async ({ tab }) => {
      await tab.open("/app/voices")
      await tab.evaluate(`${click("[data-open-sheet=voice-add]")}; ${click("#voice-add [data-record]")}`)
      await tab.until(
        "the clock",
        `/^0:0[1-9]/.test(document.querySelector("#voice-add [data-record-time]").textContent)`
      )
    }
  },
  { name: "tools-add", arrange: showing("/app/tools", "[data-open-sheet=tool-add]") },
  { name: "library-no-match", arrange: at("/app/models?q=nothing-like-this") },
  { name: "model-not-installed", arrange: at(`/app/models/m/${UNINSTALLED}`) },
  { name: "model-remove", arrange: showing(`/app/models/m/${CHAT}`, "[data-open-sheet=remove-model]") },
  { name: "get-images", arrange: at("/app/models/get?filter=images") },
  { name: "get-found", arrange: at("/app/models/get?q=harbor&kind=llm") },
  { name: "get-found-files", arrange: ({ tab }) => tab.evaluate(click(".hub-row summary")) },
  { name: "get-none-found", arrange: at("/app/models/get?q=nothing&kind=llm") },
  {
    name: "get-installing",
    arrange: async ({ tab }) => {
      await tab.open("/app/models/get?filter=transcription")
      await tab.evaluate(click(".catalog-action form button"))
      await tab.until("the download", `/Installing/.test(document.querySelector("#catalog").textContent)`)
    }
  },
  { name: "library-installing", arrange: at("/app/models") },
  {
    name: "library-cancelled",
    arrange: async (scene) => {
      const { tab } = scene
      await leavePartial(scene)
      await tab.evaluate(click("[id^=download-] button[value=cancel]"))
      await tab.until("the cancel", `!!document.querySelector("[id^=download-] button[value=resume]")`)
    }
  },
  {
    name: "model-installing",
    arrange: async ({ tab }) => {
      await tab.evaluate(click("[id^=download-] button[value=resume]"))
      await tab.until("the download", `!!document.querySelector("[id^=download-] button[value=cancel]")`)
      await tab.open("/app/models/get?filter=transcription")
      await tab.evaluate(click(".catalog-action a"))
    }
  },
  { name: "import-plan", arrange: checkImport },
  {
    name: "import-running",
    arrange: async ({ tab }) => {
      await tab.evaluate(`(() => {
        const form = document.querySelector("#import-plan form");
        for (const box of form.querySelectorAll("[type=checkbox]")) box.checked = true;
        form.requestSubmit();
      })()`)
      await tab.until("the import", `!!document.querySelector("#import-job")`)
      await Bun.sleep(1500)
    }
  },
  {
    name: "import-refused",
    arrange: async ({ tab }) => {
      await tab.open("/app/models/import")
      await tab.evaluate(`${fill("[name=source]", "not a source")}; ${click("#main form button[type=submit]")}`)
      await tab.until("the refusal", `!!document.querySelector("#import-plan [role=alert]")`)
    }
  },
  {
    name: "connect-key",
    arrange: async ({ tab }) => {
      await tab.open("/app/connect")
      await tab.evaluate(click("#connect-body form[hx-post='/app/connect/key'] button"))
      await tab.until("the key", `!!document.querySelector("[data-connect-secret]")`)
    }
  },
  { name: "keys-new", arrange: showing("/app/admin?section=keys", "[data-open-sheet=new-key]") },
  { name: "usage-all", arrange: at("/app/usage?scope=all") },
  {
    name: "chat-too-little-memory",
    arrange: async ({ tab, gateway }) => {
      await gateway.unload(CHAT)
      gateway.setAvailableMemory(3)
      await openNewChat(tab)
      await sendMessage(tab, "Is there room?")
      await tab.until("the refusal", `/memory/.test(document.querySelector("[data-error-box]")?.textContent)`)
    }
  },
  { name: "running-short", arrange: at("/app/models/running") },
  { name: "get-short", arrange: at("/app/models/get") }
]

const FIRST_RUN: ReadonlyArray<State> = [
  { name: "first-run", arrange: at("/app") },
  { name: "first-run-choose", arrange: at("/app/welcome/choose") },
  { name: "first-run-chat", arrange: at("/app/chat") },
  { name: "first-run-library", arrange: at("/app/models") },
  { name: "first-run-get", arrange: at("/app/models/get") },
  { name: "first-run-studio", arrange: at("/app/studio") },
  { name: "first-run-image", arrange: at("/app/studio/image") },
  { name: "first-run-voices", arrange: at("/app/voices") },
  { name: "first-run-running", arrange: at("/app/models/running") },
  { name: "first-run-settings", arrange: at("/app/settings") },
  { name: "first-run-usage", arrange: at("/app/usage") },
  { name: "first-run-connect", arrange: at("/app/connect") },
  {
    name: "first-run-failed",
    arrange: async ({ tab, hub }) => {
      hub.refusesDownloads = true
      await tab.open("/app/welcome/choose")
      await tab.evaluate(click(".welcome-form button[type=submit]"))
      await tab.until("the failure", `/didn.t finish/.test(document.querySelector("h1")?.textContent)`, 60_000)
    }
  },
  {
    name: "first-run-getting",
    arrange: async ({ tab, hub }) => {
      hub.refusesDownloads = false
      await tab.evaluate(click("#welcome-progress button[type=submit]"))
      await tab.until("the download", `/Getting it ready/.test(document.querySelector("h1")?.textContent)`, 60_000)
    }
  },
  { name: "first-run-chat-downloading", arrange: at("/app/chat") }
]

const MEMBER: ReadonlyArray<State> = [
  { name: "member-chat", arrange: at("/app/chat?new=1") },
  { name: "member-get", arrange: at("/app/models/get") },
  { name: "member-studio", arrange: at("/app/studio") },
  { name: "member-image", arrange: at("/app/studio/image") },
  { name: "member-connect", arrange: at("/app/connect") },
  { name: "member-settings", arrange: at("/app/settings") },
  { name: "member-usage", arrange: at("/app/usage") },
  { name: "member-refused", arrange: at("/app/admin") }
]

const OWNER: ReadonlyArray<State> = [
  { name: "owner-people", arrange: at("/app/admin?section=people") },
  { name: "owner-invite", arrange: showing("/app/admin?section=people", "[data-open-sheet=invite]") },
  { name: "owner-role", arrange: showing("/app/admin?section=people", "[data-open-sheet=role-0]") },
  { name: "owner-access", arrange: at("/app/admin?section=access") },
  { name: "owner-sign-in", arrange: at("/app/admin?section=access&form=provider") },
  { name: "owner-email", arrange: at("/app/admin?section=access&form=email") }
]

class Photographer {
  readonly failures: Array<string> = []

  constructor(
    private readonly matrix: Matrix,
    private readonly ledger: Ledger,
    private readonly axe: string,
    private readonly only: ReadonlyArray<string> | undefined
  ) {}

  private async shoot(tab: Tab, name: string) {
    const checks = new PageChecks(tab, this.ledger, this.axe)
    for (const width of this.matrix.widths) {
      for (const theme of this.matrix.themes) {
        await tab.setScreen(width, { theme, reducedMotion: true })
        await tab.settle()
        await tab.evaluate(END_TRANSITIONS)
        await tab.captureWhole(`${name}-${width}-${theme}`)
        await checks.noteViolations(name, width, theme)
      }
    }
    await tab.setScreen(NARROWEST)
    await tab.settle()
    const { over, wide } = await tab.evaluate(overflow(NARROWEST))
    if (over <= 0) return
    const capture = await tab.capture(`overflow-${name}-${NARROWEST}`)
    const detail = `${over} px too wide: ${wide.join("; ")}`
    this.ledger.findings.push({ kind: "overflow", page: name, width: NARROWEST, detail, capture })
  }

  async visit(states: ReadonlyArray<State>, scene: Scene) {
    for (const { name, arrange } of states) {
      try {
        await scene.tab.setScreen(390, { reducedMotion: true })
        await arrange(scene)
        await scene.tab.settle()
        if (this.only === undefined || this.only.some((part) => name.includes(part))) await this.shoot(scene.tab, name)
        console.log(`took  ${name}`)
      } catch (error) {
        this.failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
        console.log(`MISS  ${this.failures.at(-1)}`)
      }
    }
  }
}

export const showGallery = async (lab: Lab, matrix: Matrix, axe: string, only: ReadonlyArray<string> | undefined) => {
  const ledger = new Ledger()
  const photographer = new Photographer(matrix, ledger, axe, only)
  const hub = startHub(await lab.takePort(), await lab.takePort())
  try {
    const signedIn = async (name: string, withoutModels: boolean) => {
      const gateway = await lab.startGateway(name, { env: hub.env, withoutModels })
      const { openTab } = await openBrowser(await lab.startChrome(name), gateway.base, lab.out)
      const tab = await openTab()
      const dir = join(lab.dir, `${name}-files`)
      mkdirSync(dir)
      return { openTab, scene: { gateway, tab, hub, dir } }
    }

    const app = await signedIn("app", false)
    const pages = matrix.pages.map(({ name, path, signedOut }) => ({ name, signedOut, arrange: at(path) }))
    await photographer.visit(
      pages.filter(({ signedOut }) => signedOut),
      app.scene
    )
    await app.scene.tab.open(await newLoginLink(app.scene))
    await app.scene.tab.until("the signed-in app", `!!document.querySelector("nav")`)
    await photographer.visit(
      pages.filter(({ signedOut }) => !signedOut),
      app.scene
    )
    await photographer.visit(INSTALLED, app.scene)

    const fresh = await signedIn("fresh", true)
    await fresh.scene.tab.open(await newLoginLink(fresh.scene))
    await fresh.scene.tab.until(
      "the signed-in app",
      `!!document.querySelector("main") && !location.pathname.startsWith("/app/login")`
    )
    await photographer.visit(FIRST_RUN, fresh.scene)

    await withPeople(lab, async (people, gateway) => {
      const scene = { gateway, tab: people.tab, hub, dir: lab.dir }
      await people.signIn("alice")
      await photographer.visit(MEMBER, scene)
      await photographer.visit([{ name: "signed-out", arrange: () => people.signOut() }], scene)
      await people.signIn("carol")
      await photographer.visit(OWNER, scene)
    })
  } finally {
    hub.stop()
  }
  writeFileSync(
    join(lab.out, "findings.json"),
    JSON.stringify({ missed: photographer.failures, findings: ledger.findings }, null, 1)
  )
  return photographer.failures.length + ledger.findings.length > 0 ? FINDINGS : PASSED
}
