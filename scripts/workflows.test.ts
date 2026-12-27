// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What every workflow that can publish or sign must keep to. */
import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

interface Job {
  readonly needs?: string | ReadonlyArray<string>
  readonly uses?: string
  readonly environment?: string
  readonly permissions?: Readonly<Record<string, string>>
  readonly steps?: ReadonlyArray<{ readonly run?: string }>
}
interface Workflow {
  readonly on: Readonly<Record<string, unknown>>
  readonly jobs: Readonly<Record<string, Job>>
}

const DIR = join(import.meta.dir, "..", ".github", "workflows")
const REQUIRE_MAIN = "require-main.yml"
const workflows = readdirSync(DIR).map(
  (name) => [name, Bun.YAML.parse(readFileSync(join(DIR, name), "utf8")) as Workflow] as const
)
const jobs = workflows.flatMap(([name, workflow]) =>
  Object.entries(workflow.jobs).map(([id, job]) => ({ id: `${name} ${id}`, job, text: JSON.stringify(job) }))
)

const waitsForMain = ({ jobs }: Workflow, id: string): boolean => {
  const job = jobs[id]
  if (job?.uses === `./.github/workflows/${REQUIRE_MAIN}`) return true
  return [job?.needs ?? []].flat().some((needed) => waitsForMain({ on: {}, jobs }, needed))
}

test("a workflow started by hand that can sign or write to the repository runs from main only", () => {
  const privileged = workflows.filter(
    ([, { on, jobs }]) =>
      "workflow_dispatch" in on &&
      (JSON.stringify(jobs).includes("secrets.") ||
        Object.values(jobs).some((job) => job.permissions?.["contents"] === "write"))
  )
  expect(privileged.length).toBeGreaterThan(0)
  const unguarded = privileged.flatMap(([name, workflow]) =>
    Object.keys(workflow.jobs).flatMap((id) => (waitsForMain(workflow, id) ? [] : [`${name} ${id}`]))
  )
  expect(unguarded).toEqual([])
})

test.each([
  ["workflow_dispatch", "refs/heads/main", 0],
  ["workflow_dispatch", "refs/heads/other", 1],
  ["workflow_dispatch", "refs/tags/main", 1],
  ["pull_request", "refs/pull/1/merge", 0]
])("the main check, for %s on %s, exits %i", (GITHUB_EVENT_NAME, GITHUB_REF, status) => {
  const check = workflows.find(([name]) => name === REQUIRE_MAIN)?.[1].jobs["check"]?.steps?.[0]?.run
  expect(check).toBeDefined()
  expect(spawnSync("bash", ["-e", "-c", check!], { env: { GITHUB_EVENT_NAME, GITHUB_REF } }).status).toBe(status)
})

test("no step writes an expression into its shell command, except its own matrix", () => {
  const injected = jobs.flatMap(({ id, job }) =>
    (job.steps ?? []).flatMap(({ run = "" }) =>
      [...run.matchAll(/\$\{\{(?!\s*matrix\.)[^}]*\}\}/g)].map(([expression]) => `${id}: ${expression}`)
    )
  )
  expect(injected).toEqual([])
})

test("a job that reads a signing or automation secret uses the release environment", () => {
  const readers = jobs.filter(({ text }) => /secrets\.(APPLE_(?!TEAM_ID)|RELEASE_AUTOMATION_)/.test(text))
  expect(readers.length).toBeGreaterThan(0)
  expect(readers.filter(({ job }) => job.environment !== "release").map(({ id }) => id)).toEqual([])
})
