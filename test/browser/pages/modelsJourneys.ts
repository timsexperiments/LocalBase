// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Models, keys and settings: from a model's page to Chat, and what saves where it is changed. */
import { CHAT, MODELS } from "../gateway.ts"
import { click, type Journey, need } from "./journey.ts"

const choose = (selector: string, value: string) => `(() => {
  const field = document.querySelector(${JSON.stringify(selector)});
  field.value = ${JSON.stringify(value)};
  field.dispatchEvent(new Event("change", { bubbles: true }));
})()`

export const MODEL_JOURNEYS: ReadonlyArray<Journey> = [
  {
    name: "Models: a model's page opens Chat with that model, and asks before removing it",
    run: async ({ tab }) => {
      const other = MODELS.llm.find((id) => id !== CHAT)
      need(other, "the gateway has only one chat model")
      await tab.open(`/app/models/m/${other}`)
      const name = await tab.evaluate(`document.querySelector("#model-title").textContent.trim()`)
      await tab.evaluate(click("[data-open-sheet=remove-model]"))
      await tab.until("the question", `document.querySelector("#remove-model").open`)
      await tab.evaluate(click("#remove-model [data-close-sheet]"))
      await tab.evaluate(
        `[...document.querySelectorAll("#main a.btn-primary")].find((a) => a.textContent === "Chat").click()`
      )
      const chosen = `document.querySelector("[data-model-name]")?.textContent.trim()`
      await tab.until("Chat with that model", `${chosen} === ${JSON.stringify(name)}`)
    }
  },
  {
    name: "Models: removing a model deletes it, says what that freed, and leaves the others",
    run: async ({ tab }) => {
      // The journeys share a gateway, and no later one needs a second chat model.
      const gone = MODELS.llm.find((id) => id !== CHAT)
      if (gone === undefined) throw new Error("the gateway has only one chat model")
      const row = (id: string) => `!!document.querySelector("#model-list a[href='/app/models/m/${id}']")`
      await tab.open("/app/models")
      need(await tab.evaluate(row(gone)), "the model is not listed")
      await tab.open(`/app/models/m/${gone}`)
      await tab.evaluate(click("[data-open-sheet=remove-model]"))
      await tab.until("the question", `document.querySelector("#remove-model").open`)
      await tab.evaluate(click("#remove-model button[type=submit]"))
      await tab.until("what it freed", `/is free again/.test(document.querySelector("#main")?.textContent)`)
      need(!(await tab.evaluate(row(gone))), "the removed model is still listed")
      need(await tab.evaluate(row(CHAT)), "another model went too")
      await tab.open(`/app/models/m/${gone}`)
      need(!(await tab.evaluate(`!!document.querySelector("#remove-model")`)), "it can be removed again")
    }
  },
  {
    name: "Connect: a key is named after its app, and the page says when its first request arrives",
    run: async ({ tab, gateway }) => {
      await tab.open("/app/connect")
      await tab.evaluate(choose("#connect-body [name=client]", "zed"))
      await tab.evaluate(click("#connect-body form[hx-post='/app/connect/key'] button"))
      await tab.until("the key", `!!document.querySelector("[data-connect-secret]")`)
      const waiting = `document.querySelector("#connect-body").textContent.includes("Waiting for the first request")`
      need(await tab.evaluate(waiting), "the page does not wait for a request")
      const key = await tab.evaluate(`document.querySelector("[data-connect-secret]").textContent.trim()`)
      const answer = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: CHAT, messages: [{ role: "user", content: "fake:reply hello" }] })
      })
      await answer.text()
      await tab.until(
        "the first request",
        `/First request received/.test(document.querySelector("#connect-body").textContent)`
      )
      await tab.open("/app/admin?section=keys")
      need(
        await tab.evaluate(`/Zed[^]*Last counted use today/.test(document.querySelector("#main").textContent)`),
        "no last use"
      )
    }
  },
  {
    name: "Admin: a starting point ticks what an app needs and nothing else",
    run: async ({ tab }) => {
      await tab.open("/app/admin?section=keys")
      await tab.evaluate(click("[data-open-sheet=new-key]"))
      const ticked = `[...document.querySelectorAll("#new-key input[name=scopes]:checked")].map((box) => box.value).join(" ")`
      await tab.evaluate(click("#new-key [data-perm-preset*=embeddings]"))
      const got = await tab.evaluate(ticked)
      need(got === "inference:chat inference:embeddings models:read", `the preset ticked ${got}`)
    }
  },
  {
    name: "Settings: the context size and the usage switch save as they change",
    run: async ({ tab }) => {
      await tab.open("/app/settings")
      for (const size of ["8192", "auto"]) {
        await tab.evaluate(choose("#context-size-input", size))
        await tab.until(
          `${size} saved`,
          `/Saved/.test(document.querySelector("#context-size [role=status]")?.textContent)`
        )
        await tab.open("/app/settings")
        need(
          (await tab.evaluate(`document.querySelector("#context-size-input").value`)) === size,
          `${size} was not kept`
        )
      }
      await tab.open("/app/usage")
      const recording = `document.querySelector("#usage-recording").checked`
      for (const said of ["Recording is off", "Recording is on"]) {
        await tab.evaluate(click("#usage-recording"))
        // The new switch does nothing until htmx has settled.
        await tab.until(
          said,
          `document.querySelector("#usage-body [role=status]")?.textContent.includes("${said}") && !document.querySelector(".htmx-added, .htmx-swapping, .htmx-settling")`
        )
      }
      need(await tab.evaluate(recording), "recording stayed off")
    }
  }
]
