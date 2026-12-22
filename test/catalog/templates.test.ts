// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { pipelineTemplate } from "../../src/catalog/templates.ts"
import { IMAGE_LORA_BASES, IMAGE_PIPELINES } from "../../src/hub/classify.ts"

const named = [...Object.values(IMAGE_PIPELINES), ...Object.values(IMAGE_LORA_BASES)].map((p) => p.template)

test.each([...new Set(named)])("the pipeline template %s is in this build", (id) => {
  expect(pipelineTemplate(builtInCatalog(), id)?.modelId).toBe(id)
})
