// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the Video studio says when the picture it was opened with doesn't come. */
import { expect, test } from "bun:test"
import { script, useGlobals } from "./support.ts"

const use = useGlobals()

test.each<[string, () => Promise<Response>, string]>([
  ["is gone", async () => new Response("", { status: 404 }), "That picture is no longer here. Choose another."],
  ["fails for a moment", async () => new Response("", { status: 503 }), "That picture couldn’t be loaded. Try again."],
  ["can't be reached", () => Promise.reject(new TypeError("offline")), "That picture couldn’t be loaded. Try again."]
])("a picture to start from that %s says so", async (_, answer, says) => {
  const said = { textContent: "" }
  const part = { querySelector: () => ({ removeAttribute: () => {} }), dataset: {} }
  const form = {
    dataset: { startFrom: "/app/lab/results/x" },
    querySelector: () => part,
    querySelectorAll: () => [said]
  }
  use({ document: { querySelector: () => form, addEventListener: () => {} }, fetch: answer })
  await script("video", true)
  await Bun.sleep(0)
  expect(said.textContent).toBe(says)
})
