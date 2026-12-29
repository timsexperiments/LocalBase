// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a person does: signing in, chatting, using Studio, and getting past what goes wrong. */
import { join } from "node:path"
import { CHAT, MODELS } from "../gateway.ts"
import { wav } from "../wav.ts"
import {
  fill,
  IS_SENDING,
  type Journey,
  LAST_REPLY,
  makeInStudio,
  makePicture,
  MICROPHONES_OFF,
  need,
  openNewChat,
  replyIncludes,
  sendMessage,
  type Setting,
  slowMicrophone
} from "./journey.ts"
import type { Tab } from "./tab.ts"

export const newLoginLink = async ({ gateway }: Pick<Setting, "gateway">) => {
  const { data } = JSON.parse(await gateway.cli("--json", "access", "login-link"))
  need(data?.url, "login-link printed no address")
  return data.url as string
}

const SIGNED_IN = `location.pathname.startsWith("/app/") && !location.pathname.startsWith("/app/login") && !!document.querySelector("nav")`
const ASKS_TO_SIGN_IN = `document.querySelector(".welcome-title")?.textContent.includes("Sign in")`

/** A finished picture with a long prompt, so the matrix sees pages with content and not only empty ones. */
export const makeLongPromptPicture = (tab: Tab) =>
  makePicture(tab, `A long prompt with ${"unbrokenword".repeat(8)} and some more words after it`)

/** Nothing else can run without this one. */
export const SIGN_IN: Journey = {
  name: "a first-run link signs in once, and leaves nothing of its token in the address",
  run: async (setting) => {
    const { tab, gateway, openTab } = setting
    await tab.open("/app/chat")
    await tab.until("the sign-in page", ASKS_TO_SIGN_IN)
    const namesCommand = `document.body.textContent.includes("local-base access login-link")`
    need(await tab.evaluate(namesCommand), "the sign-in page does not name the command")

    const link = await newLoginLink(setting)
    await tab.open(link)
    await tab.until("the signed-in app", SIGNED_IN)
    need(!(await tab.evaluate(`location.href.includes("token") || location.hash.length > 1`)), "the token stayed")
    need(await tab.hasSessionCookie(), `no HttpOnly session cookie from ${gateway.base}`)

    const other = await openTab()
    try {
      await other.open(link)
      await other.until(
        "the used link's refusal",
        `/run out/.test(document.querySelector(".welcome-title")?.textContent)`
      )
      need(!(await other.hasSessionCookie()), "a used link set a session cookie")
      await other.open(await newLoginLink(setting))
      await other.until("a new link opened over the used one to sign in", SIGNED_IN)
    } finally {
      await other.close()
    }
  }
}

export const JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "a first chat gets its reply",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:reply The harbor is quiet today.")
      await tab.until("the reply", replyIncludes("The harbor is quiet today."))
      await tab.until("the send button back", `!(${IS_SENDING})`)
    }
  },
  {
    name: "a streaming reply can be stopped, keeping what it had",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:slow 400")
      await tab.until("the reply to start", replyIncludes("w3 "))
      await tab.evaluate(`document.querySelector("[data-stop]").click()`)
      await tab.until("the reply to stop", `!(${IS_SENDING})`)
      const words = await tab.evaluate(`(${LAST_REPLY}).trim().split(/\\s+/).length`)
      need(words >= 3 && words < 400, `after Stop the reply has ${words} words`)
    }
  },
  {
    name: "HTML in a reply is shown and not run",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, `fake:reply <img src=x onerror="window.injected=1"> done`)
      await tab.until("the reply", replyIncludes("done"))
      const injected = `!!window.injected || !!document.querySelector("[data-messages] .reply img[src=x]")`
      need(!(await tab.evaluate(injected)), "HTML from a reply ran in the page")
    }
  },
  {
    name: "dictation puts what was said in the message box, and is told the chat's names",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:reply Siobhan is there")
      await tab.until("the reply", replyIncludes("Siobhan is there"))
      await tab.evaluate(`{
        const send = window.fetch
        window.fetch = (to, init) => {
          if (init?.body instanceof FormData) window.told = init.body.get("prompt")
          return send(to, init)
        }
      }`)
      // It is off until the reply has ended, which is a moment after its last word shows.
      await tab.until("the microphone button", `!document.querySelector("[data-dictate]").disabled`)
      await tab.evaluate(`document.querySelector("[data-dictate]").click()`)
      await tab.until("the recording", `!document.querySelector("[data-dictate-stop]").hidden`)
      await Bun.sleep(1000) // a recording needs a length
      await tab.evaluate(`document.querySelector("[data-dictate]").click()`)
      await tab.until("the transcript", `document.querySelector("#chat-input").value.includes("harbor")`, 30_000)
      const told = await tab.evaluate("window.told")
      need(told === "Siobhan.", `the transcription model was told ${JSON.stringify(told)}`)
    }
  },
  {
    name: "dictation pressed twice while the microphone opens leaves it off",
    run: async ({ tab }) => {
      await openNewChat(tab)
      await tab.evaluate(slowMicrophone)
      const press = `document.querySelector("[data-dictate]").click()`
      await tab.evaluate(`${press}; ${press}`)
      await tab.until("the microphone to be off", MICROPHONES_OFF)
      need(await tab.evaluate(`document.querySelector("[data-dictate-stop]").hidden`), "it still records")
    }
  },
  {
    name: "on a phone, typing hides the tab bar and keeps the field in view",
    run: async ({ tab }) => {
      for (const [path, field, docked] of [
        ["/app/chat", "#chat-input", true],
        ["/app/studio/image", "#lab-prompt", true],
        ["/app/studio/decisions", "#decide-situation", false]
      ] as const) {
        await tab.setScreen(390)
        await tab.open(path)
        await tab.evaluate(`document.querySelector("${field}").focus()`)
        const keyboardOpen = { width: 390, height: 460, deviceScaleFactor: 2, mobile: true }
        await tab.send("Emulation.setDeviceMetricsOverride", keyboardOpen)
        await tab.until(
          `all of ${field} in view on ${path}, with no tab bar`,
          `(() => {
            const box = document.querySelector("${field}").getBoundingClientRect();
            return getComputedStyle(document.querySelector("nav.tabbar")).display === "none" && box.top >= 0 && box.bottom <= (${docked} ? innerHeight : document.querySelector("[data-docked]").getBoundingClientRect().top);
          })()`
        )
        // Padding under a docked field makes iOS move the page on every key, which this browser can't show.
        const padding = await tab.evaluate(`getComputedStyle(document.documentElement).scrollPaddingBottom`)
        need(!docked || padding === "0px", `${path} asks for ${padding} below the caret while typing`)
      }
      await tab.setScreen(390)
    }
  },
  {
    name: "a box that grows with its text is as small again as soon as the text is gone",
    run: async ({ tab }) => {
      for (const [path, field] of [
        ["/app/chat", "#chat-input"],
        ["/app/studio/image", "#lab-prompt"],
        ["/app/studio/decisions", "#lab-prompt"]
      ] as const) {
        await tab.open(path)
        const heights = await tab.evaluate(`(() => {
          const area = document.querySelector("${field}");
          return ["a", "a\\n".repeat(6), "a"].map((text) => {
            area.value = text;
            area.dispatchEvent(new Event("input", { bubbles: true }));
            return area.offsetHeight;
          });
        })()`)
        const [one, many, again] = heights as [number, number, number]
        need(many > one && again === one, `${field} on ${path} went ${JSON.stringify(heights)}`)
      }
    }
  },
  {
    name: "Image makes a picture, and its viewer is accessible",
    run: async ({ tab, checks }) => {
      await makePicture(tab, "a paper boat")
      await tab.evaluate(`document.querySelector("#lab-items .image-open").click()`)
      await tab.until("the viewer", `!!document.querySelector("dialog.viewer[open]")`)
      await checks.noteViolations("image viewer", 390)
    }
  },
  {
    name: "Speech makes audio with a player",
    run: async ({ tab }) => {
      await makeInStudio(tab, "speech", "Good morning, this is a test.")
      await tab.until("the player", `!!document.querySelector("#lab-items [data-speech-player] audio[src]")`, 30_000)
    }
  },
  {
    name: "Transcribe turns a file into text",
    run: async ({ tab, dir }) => {
      const file = join(dir, "speech.wav")
      await Bun.write(file, wav(1))
      await tab.open("/app/studio/transcribe")
      await tab.until("the file input", `!!document.querySelector("[data-audio-input]")`)
      await tab.chooseFile("[data-audio-input]", file)
      const transcript = `[...document.querySelectorAll("#lab-items [data-transcript]")].some((t) => t.textContent.includes("harbor"))`
      await tab.until("the transcript", transcript, 30_000)
    }
  },
  {
    name: "Decisions answers a question",
    run: async ({ tab, checks }) => {
      await tab.open("/app/studio/decisions")
      await tab.until("the form", `document.querySelectorAll("[data-option][data-part=name]").length >= 2`)
      await tab.evaluate(fill("#decide-situation", "A customer asks for a refund"))
      await tab.evaluate(`["Refund", "Decline"].forEach((name, i) => {
        const option = document.querySelectorAll("[data-option][data-part=name]")[i];
        option.value = name;
        option.dispatchEvent(new Event("input", { bubbles: true }));
      })`)
      await tab.evaluate(
        `${fill("#lab-prompt", "What should we do?")}; document.querySelector("#decide").requestSubmit()`
      )
      await tab.until(
        "the answer",
        `/Refund|Decline/.test(document.querySelector("[data-result]:not([hidden])")?.textContent)`
      )
      await checks.noteViolations("decision answer", 390)
    }
  },
  {
    name: "little memory: chat still answers, and says it may be slower",
    run: async ({ tab, gateway }) => {
      // What a model held never shows as free on this host, so none may be loaded.
      for (const model of Object.values(MODELS).flat()) await gateway.unload(model)
      gateway.setAvailableMemory(14)
      try {
        await openNewChat(tab)
        await sendMessage(tab, "fake:reply in a small space")
        await tab.until("the reply", replyIncludes("in a small space"), 30_000)
        const advice = `/slower/.test(document.querySelector("#memory-strip .strip-advice")?.textContent)`
        await tab.until("the strip to say so", advice)
        await tab.capture("reduced-load")
      } finally {
        await gateway.unload(CHAT)
        gateway.setAvailableMemory(48)
      }
    }
  },
  {
    name: "too little memory: chat explains, and Try again works once there is room",
    run: async ({ tab, gateway }) => {
      await gateway.unload(CHAT)
      gateway.setAvailableMemory(3)
      try {
        await openNewChat(tab)
        await sendMessage(tab, "fake:reply room now")
        const refusal = `/Not enough free memory/.test(document.querySelector("[data-error-box]")?.textContent)`
        await tab.until("the refusal", refusal)
        await tab.capture("memory-refusal")
        const why = await tab.evaluate(`document.querySelector("[data-error-box] details p").textContent`)
        need(/needs? .*GiB/.test(String(why)), `the refusal's Why says: ${why}`)
        const free = `document.querySelector("[data-strip-free]")?.textContent === "3 GiB free"`
        await tab.until("the gauge to show what is free", free)
        const spoken = await tab.accessibleName("#memory-strip .strip")
        need(/[a-z.,:;]\s+3 GiB free/.test(spoken), `the memory strip reads as: ${spoken}`)
      } finally {
        gateway.setAvailableMemory(48)
      }
      // Refusals go on for a few seconds after memory comes back, until several samples agree.
      const tryAgain = `(() => {
        if ([...document.querySelectorAll("[data-messages] .reply")].at(-1)?.textContent.includes("room now")) return true;
        [...document.querySelectorAll("[data-error-box] button")].find((b) => /Try again/.test(b.textContent))?.click();
        return false;
      })()`
      await tab.until("the reply after Try again", tryAgain, 30_000)
    }
  },
  {
    name: "a backend killed in mid-reply: the page says so, and the next message works",
    run: async ({ tab, gateway }) => {
      await openNewChat(tab)
      await sendMessage(tab, "fake:slow 400")
      await tab.until("the reply to start", replyIncludes("w3 "))
      const killed = await gateway.killBackends("llama-server")
      need(killed === 1, `killed ${killed} backends`)
      await tab.until("the reply to end", `!(${IS_SENDING})`)
      await tab.capture("backend-killed")
      const shown = await tab.evaluate(
        `["[data-messages] article:last-child", "[data-error-box]"].map((s) => document.querySelector(s)?.textContent).join(" ")`
      )
      need(/interrupt|stopp|failed|try again|didn.t finish|couldn.t|unavailable/i.test(shown), `it says only: ${shown}`)
      await openNewChat(tab)
      await sendMessage(tab, "fake:reply back again")
      await tab.until("the next reply", replyIncludes("back again"), 30_000)
    }
  },
  {
    name: "ending every session sends this browser back to sign-in, and a new link works",
    run: async (setting) => {
      const { tab, gateway } = setting
      await gateway.cli("access", "login-link", "--revoke")
      await tab.open("/app/chat")
      await tab.until("the sign-in page", ASKS_TO_SIGN_IN)
      await tab.open(await newLoginLink(setting))
      await tab.until("the signed-in app", SIGNED_IN)
    }
  }
]
