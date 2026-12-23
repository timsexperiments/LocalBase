// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The recorded Hugging Face, and clients of it. */
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { PUBLIC_ENDPOINT } from "../../src/hub/classify.ts"
import { Client } from "../../src/hub/client.ts"
import { serveLocal } from "../effects.ts"
import { tempDir } from "../tempDirs.ts"

export const HUB_TESTDATA = join(import.meta.dir, "testdata")

/** A client of testdata/hub, whose files are named by public URL. */
export const recordedHub = () => {
  const missing: Array<string> = []
  const { url } = serveLocal((request) => {
    const asked = PUBLIC_ENDPOINT + request.url.replace(/^[a-z]+:\/\/[^/]+/, "")
    const file = join(HUB_TESTDATA, "hub", `${createHash("sha256").update(asked).digest("hex").slice(0, 24)}.json`)
    if (!fs.existsSync(file)) {
      missing.push(asked)
      return new Response(null, { status: 404 })
    }
    const { body, status } = JSON.parse(fs.readFileSync(file, "utf8")) as { status: number; body: string }
    return new Response(body, { status })
  })
  return { client: new Client({ root: tempDir(), endpoint: url }), missing }
}

/** A root directory whose response cache may be written. */
export const cachingRoot = () => {
  const root = tempDir()
  fs.writeFileSync(join(root, ".localbase-root.json"), "{}", { mode: 0o600 })
  return root
}
