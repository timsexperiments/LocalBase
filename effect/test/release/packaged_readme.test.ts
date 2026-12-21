// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { packagedReadme, runtimeNotices } from "../../scripts/package.ts"

const commit = "36521a6914ba83e9db7041818dbe5182d7f1dce6"
const repo = "timsexperiments/LocalBase"
const base = `https://github.com/${repo}`

test("runtime notices include license texts and instructions for rebuilding both entry points", () => {
  const text = runtimeNotices()
  for (const expected of [
    "GNU LESSER GENERAL PUBLIC LICENSE",
    "UNICODE LICENSE",
    "OpenSSL",
    "src/main.ts src/gateway/runs/storeWorker.ts",
    "For at least three years"
  ])
    expect(text).toContain(expected)
  expect(text).not.toContain("build src/cli.ts")
})

describe("packaged README links", () => {
  test("relative links point at the packaged commit", () => {
    const out = packagedReadme(
      [
        "[AI SDK](AI-SDK.md) and [config](../docs/declarative-config.md#apply).",
        "[notes](docs/port/) and ![logo](img/a.png 'Logo')",
        "[ref]: docs/coding-agents.md"
      ].join("\n"),
      commit,
      repo
    )
    expect(out).toBe(
      [
        `[AI SDK](${base}/blob/${commit}/effect/AI-SDK.md) and [config](${base}/blob/${commit}/docs/declarative-config.md#apply).`,
        `[notes](${base}/tree/${commit}/effect/docs/port) and ![logo](${base}/blob/${commit}/effect/img/a.png 'Logo')`,
        `[ref]: ${base}/blob/${commit}/effect/docs/coding-agents.md`
      ].join("\n")
    )
  })

  test("absolute links, anchors, code and fenced blocks are unchanged", () => {
    const text = [
      "[site](https://example.com/a) [mail](mailto:a@b.c) [here](#windows-x64-preview)",
      "Use `[x](y.md)` literally.",
      "```md",
      "[x](y.md)",
      "```"
    ].join("\n")
    expect(packagedReadme(text, commit, repo)).toBe(text)
  })

  test("rejects abbreviated commits and links outside the repository", () => {
    expect(() => packagedReadme("[a](b.md)", "36521a691", repo)).toThrow("full commit")
    expect(() => packagedReadme("[a](../../x.md)", commit, repo)).toThrow("leaves the repository")
  })

  test("the Effect README keeps no relative links once packaged", () => {
    const source = readFileSync(join(import.meta.dir, "../../README.md"), "utf8")
    const out = packagedReadme(source, commit, repo)
    const unfenced = out.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "")
    const targets = [...unfenced.matchAll(/\]\(([^)\s]+)/g)].map((m) => m[1]!)
    expect(targets.length).toBeGreaterThan(5)
    for (const target of targets) expect(target).toMatch(/^(https?:|mailto:|#)/)
    expect(out).toContain(`${base}/blob/${commit}/docs/release-checklist.md`)
    expect(source).toContain("](../docs/release-checklist.md)")
  })
})
