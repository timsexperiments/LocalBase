// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { canonical } from "../../src/root/canonical.ts"
import { shellQuote } from "../../src/root/secure.ts"
import { STAGE_LOCK_NAME, STAGE_PREFIX, stageParent, stageTag, tryLock } from "../../src/store/walFiles.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { tinyChat } from "./models.ts"
import { type Cli, hostOf, roomyHost, run, sandbox } from "./harness.ts"

const box = sandbox()

test("models show says whether each model is enabled and the default", async () => {
  const cli = await box.root()
  await cli.ok(
    "configure --no-create-key --llm-models qwen3.5-4b-q4_k_m,qwen3.8-27b-q4_k_m --active-llm qwen3.8-27b-q4_k_m"
  )
  for (const [id, said, status] of [
    ["qwen3.8-27b-q4_k_m", "Not installed · Enabled · Default", { enabled: true, default: true }],
    ["qwen3.5-4b-q4_k_m", "Not installed · Enabled", { enabled: true, default: false }],
    ["clef-q4_k_m", "Not installed · Disabled", { enabled: false, default: false }]
  ] as const) {
    expect(await cli.ok(`models show ${id}`)).toMatch(new RegExp(`Status: +${said}\\n`))
    expect(await cli.json(`models show ${id}`)).toMatchObject({ status })
  }
})

test("models catalog filters and sorts as its flags ask", async () => {
  const cli = box.noRoot(roomyHost())
  const sizes = async (flags: string) =>
    (await cli.json(`models catalog ${flags}`)).models.map((m: { storageGb: number }) => m.storageGb)
  const smallestFirst = await sizes("--kind llm --capability tool-calling --fits --sort size")
  expect(smallestFirst.length).toBeGreaterThan(1)
  expect(smallestFirst).toEqual(smallestFirst.toSorted((a: number, b: number) => a - b))
  expect(await sizes("--kind llm --capability tool-calling --fits --sort size --reverse")).toEqual(
    smallestFirst.toReversed()
  )
  expect(await sizes("--installed")).toEqual([])
  await cli.refused("sort: Invalid option", "models catalog --sort age")
})

test("an auth profile is listed by its headers' names, never their values", async () => {
  const cli = await box.root()
  box.env({ MIRROR_TOKEN: "planted-mirror-token" })
  await cli.ok("auth-profiles add --id mirror --origin https://models.example --header-env X-Token=MIRROR_TOKEN")
  const listed = await cli.ok("auth-profiles list")
  expect(listed).toContain("mirror: X-Token -> https://models.example")
  const { profiles } = await cli.json("auth-profiles list")
  expect(profiles).toEqual([{ id: "mirror", origins: ["https://models.example"], headerNames: ["X-Token"] }])
})

test("models list names the loose files by kind and skips hidden ones", async () => {
  const cli = await box.root()
  for (const name of ["llm/zeta.gguf", "llm/alpha.safetensors", "llm/.hidden.gguf", "stt/voice.bin"]) {
    mkdirSync(join(cli.dir, "models", name, ".."), { recursive: true, mode: 0o700 })
    writeFileSync(join(cli.dir, "models", name), "x", { mode: 0o600 })
  }
  const file = { source: "file", complete: true }
  expect((await cli.json("models list")).models).toEqual([
    { id: "alpha.safetensors", kind: "llm", ...file },
    { id: "zeta.gguf", kind: "llm", ...file },
    { id: "voice.bin", kind: "stt", ...file }
  ])
  expect(await cli.ok("models list --kind llm")).toBe("alpha.safetensors (model file)\nzeta.gguf (model file)\n")
})

test("an imported model's definition can be exported, deleted and added back", async () => {
  const cli = await box.root(roomyHost())
  const weights = box.path("weights-q4_k_m.gguf")
  writeMoEGGUF(weights, 3 * 2 ** 30 + 300 * 2 ** 20)
  const planned = await cli.ok(`models import ${weights} --task chat --id mine --dry-run`)
  expect(planned).toContain("weights-q4_k_m.gguf (weights, 3.5 GB, ")
  expect(planned).toContain("Total: 3.5 GB\n")
  writeMoEGGUF(weights, 1 << 20)
  await cli.ok(`models import ${weights} --task chat --id mine --name Mine`)
  expect(await cli.ok("models list")).toBe(`llm:mine (imported from ${weights})\n`)
  const file = box.write("mine.json", (await cli.run("models export mine")).stdout)

  await cli.refused("already exists", "models add-definition", file)
  await cli.refused("re-run with --yes", "models delete mine")
  await cli.ok("models delete mine --yes")
  for (const id of ["mine", "qwen3.5-4b-q4_k_m"])
    await cli.refused("is not an imported model", `models delete ${id} --yes`)
  await cli.refused("unable to read", "models add-definition", join(cli.dir, "missing.json"))
  await cli.refused("not valid JSON", "models add-definition", box.write("not.json", "{not json"))
  expect(await cli.ok("models add-definition", file)).toContain("Added mine")
  expect(await cli.ok("models list")).toBe(`llm:mine (imported from ${weights}, files missing)\n`)
})

test("a custom URL isn't contacted until it is confirmed", async () => {
  const mirror = box.server(() => new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/4000" } }))
  const preview = (flags = "") =>
    box
      .noRoot(roomyHost())
      .json(`models import ${mirror.url}/demo.gguf --allow-http --allow-private --dry-run ${flags}`)
  expect((await preview()).status).toBe("confirm_source")
  expect(mirror.asked).toEqual([])
  expect((await preview("--yes")).status).toBe("choose_task")
  expect(await preview("--yes --task chat")).toMatchObject({
    ...{ status: "planned", plan: { totalBytes: 4000 }, unchecked: expect.arrayContaining(["inference"]) }
  })
})

test("forget-peaks forgets one model's peaks, for every backend and file", async () => {
  const cli = await box.root()
  for (const [modelId, artifactSha256, launchShape] of [
    ["a-model", "sha1", "default"],
    ["a-model", "sha1", "backend=x"],
    ["a-model", "sha2", "backend=y"],
    ["other", "sha1", "default"]
  ] as const)
    await cli.store((st) =>
      st.recordObservedPeak({ modelId, artifactSha256, launchShape, peakBytes: 2 ** 30, method: "footprint" })
    )
  expect(await cli.ok("models forget-peaks a-model")).toContain("Forgot 3 memory peaks for a-model")
  expect(await cli.ok("models forget-peaks a-model")).toContain("No memory peaks")
  expect(await cli.json("models forget-peaks other")).toMatchObject({ forgotten: 1 })
})

const SHA = "a".repeat(40)

/** A Hub with one repository, and the root's saved token sent to it. */
const fakeHub = () => {
  const tokens: Array<string> = []
  const demo = { id: "demo/example", sha: SHA, pipeline_tag: "text-generation" }
  const siblings = [{ rfilename: "example-Q4_K_M.gguf", lfs: { sha256: "b".repeat(64), size: 2_000_000_000 } }]
  const hub = box.server((req) => {
    tokens.push(req.headers.get("authorization") ?? "")
    const { pathname } = new URL(req.url)
    if (pathname === "/api/models") return [{ ...demo, tags: ["gguf"], downloads: 50 }]
    return pathname.includes("demo/example") ? { ...demo, siblings } : new Response(null, { status: 404 })
  })
  box.env({ HF_ENDPOINT: hub.url, HF_TOKEN: "", XDG_CACHE_HOME: box.path("cache") })
  return { ...hub, tokens }
}

test("models search sends the saved token, and writes nothing to the database", async () => {
  const { tokens } = fakeHub()
  const cli = await box.root()
  await cli.ok("configure --no-create-key --hf-token hf_planted_search_token")
  // A database an older version left, which opening it for writing would migrate.
  const db = new Database(cli.db)
  db.run("DROP TABLE model_placements")
  db.close()
  const before = readFileSync(cli.db)
  expect(await cli.ok("models search qwen")).not.toContain("Could not read")
  expect(tokens).toContain("Bearer hf_planted_search_token")
  expect(readFileSync(cli.db).equals(before)).toBe(true)
})

test.each(["0", "101", "1.5", "0x10", "lots"])("models search refuses --limit %s", (limit) =>
  box.noRoot().refused("--limit", `models search qwen --limit ${limit}`)
)

test("a Hub model is previewed without a root, and added only at the revision reviewed", async () => {
  fakeHub()
  const cli = box.noRoot()
  const fit = { verdict: expect.any(String) }
  expect((await cli.json("models search demo --preview")).results[0].preview).toMatchObject({
    ...{ defaultPath: "example-Q4_K_M.gguf", choices: [{ sizeBytes: 2_000_000_000, fit }] }
  })
  const add = "models add hf:demo/example:q4_k_m --id preview-model"
  expect(await cli.json(`${add} --dry-run`)).toMatchObject({
    ...{ dryRun: true, modelId: "preview-model", revision: SHA, totalBytes: 2_000_000_000, fit, installedPath: null }
  })
  const added = join(cli.dir, "catalog.d", "preview-model.json")
  expect(existsSync(cli.db)).toBe(false)
  expect((await cli.run(`${add} --dry-run --install`)).code).not.toBe(0)
  expect((await cli.run(`${add} --expect-revision ${"c".repeat(40)}`)).out).toContain("revision changed")
  expect(existsSync(added)).toBe(false)
  await cli.ok(`${add} --expect-revision ${SHA}`)
  expect(existsSync(added)).toBe(true)
})

test("every command judges the fit with the saved memory reserve", async () => {
  fakeHub()
  const cli = (await box.root()).on(hostOf(32))
  const id = "qwen3.5-4b-q4_k_m"
  const listed = async (command: string) =>
    (await cli.json(command)).models.find((m: { modelId: string }) => m.modelId === id)?.fitVerdict
  const verdicts = async () => [
    (await cli.json("models search demo --preview")).results[0].preview.choices[0].fit.verdict,
    (await cli.json("models add hf:demo/example:q4_k_m --id mine --dry-run")).fit.verdict,
    await listed("models catalog"),
    await listed("models recommend")
  ]
  expect(await verdicts()).toEqual(["fits", "fits", "fits", "fits"])
  await cli.store((st) =>
    Effect.flatMap(st.loadConfig(), (c) => st.saveConfig({ ...c, systemReserve: { percent: 15, minimumGb: 30 } }))
  )
  expect(await verdicts()).toEqual(["wont-fit", "wont-fit", "wont-fit", undefined])
})

test("an id that breaks the rule is refused before the Hub is asked", async () => {
  const hub = fakeHub()
  const cli = await box.root()
  for (const id of ["a".repeat(129), "Upper", "-lead", "has space"])
    await cli.refused(
      "id: use lowercase letters, digits, '.', '_' and '-'",
      "models add hf:org/repo-GGUF",
      `--id=${id}`
    )
  expect(hub.asked).toEqual([])
  await cli.run(`models add hf:org/repo-GGUF --id ${"a".repeat(128)}`)
  expect(hub.asked.length).toBeGreaterThan(0)
})

/**
 * A private copy of the root's database, as an interrupted read leaves it, or as a read still going has it
 * (hold). Its name's process is alive, so only the lock says whether its reader has gone.
 */
const readCopy = async (cli: Cli, name: string, hold = false) => {
  const tag = await run(Effect.flatMap(canonical(cli.dir), stageTag))
  const dir = join(await run(stageParent), `${STAGE_PREFIX}${process.ppid}-${tag}-${name}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, "local-base.db"), "0123456789", { mode: 0o600 })
  const fd = openSync(join(dir, STAGE_LOCK_NAME), "w", 0o600)
  if (!hold) closeSync(fd)
  else {
    expect(tryLock(fd)).toBe(true)
    box.cleanup(() => closeSync(fd))
  }
  return dir
}

test("doctor names a private copy an interrupted read left, and uninstall removes this root's only", async () => {
  const cli = await box.root()
  const left = await readCopy(cli, "one")
  const live = await readCopy(cli, "held", true)
  const said = await cli.ok("doctor")
  expect(said).toContain(
    `left a private copy of this root's database at ${shellQuote(left)} (10 bytes). It may hold secrets. To delete it: rm -rf ${shellQuote(left)}`
  )
  expect(said).not.toContain(live)
  expect((await cli.json("doctor")).leftoverReadCopies).toEqual([{ path: left, bytes: 10 }])
  expect(existsSync(left)).toBe(true)

  const second = await readCopy(cli, "two")
  const other = await readCopy(await box.root(), "other")
  const out = await cli.ok("uninstall --yes")
  expect([left, second, live, other].map((p) => existsSync(p))).toEqual([false, false, true, true])
  expect(out).toContain("Removed 2 private copies of this root's database left by interrupted reads.")
  expect(out).toContain(`a private copy at ${shellQuote(live)}. It's left on purpose`)
  expect(out).not.toContain(other)
  expect(out).toContain("Its audit log goes with it.")
  expect(out).not.toContain("installed LocalBase service")
})

test("installing over a damaged file says why it is downloaded again, and logs it", async () => {
  const cli = await box.root()
  writeFileSync(await tinyChat(cli.dir, "tiny"), "BAD!")
  box.env({ HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "" }) // no download gets out
  const ran = await cli.run("--json models install tiny")
  expect(ran.stderr).toContain("so LocalBase downloads it again: its checksum should be ")
  expect(JSON.parse(ran.stdout)).toMatchObject({ ok: false, error: { reason: "network" } })
  expect(readFileSync(join(cli.dir, "logs", "events.jsonl"), "utf8")).toContain("A model file failed its check.")
})
