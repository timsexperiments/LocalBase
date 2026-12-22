// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Prints what a compiled binary embeds: the static files' digest and the templates' count. */
import { createHash } from "node:crypto"
import { STATIC_FILES, TEMPLATE_FILES } from "../../src/web/assets.ts"
import { staticFile } from "../../src/web/assets.ts"

const h = createHash("sha256")
for (const [name] of STATIC_FILES) h.update(name).update(staticFile(name) ?? new Uint8Array())
console.log(
  JSON.stringify({ files: STATIC_FILES.length, templates: Object.keys(TEMPLATE_FILES).length, digest: h.digest("hex") })
)
