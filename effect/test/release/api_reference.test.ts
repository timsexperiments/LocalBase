// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderReference } from "../../scripts/openapi-docs.ts"
import { REPO } from "../fixture.ts"

test("docs/api-reference.md is what the OpenAPI document gives", () => {
  const document = readFileSync(join(REPO, "effect/assets/openapi.json"), "utf8")
  expect(renderReference(document)).toBe(readFileSync(join(REPO, "docs/api-reference.md"), "utf8"))
})
