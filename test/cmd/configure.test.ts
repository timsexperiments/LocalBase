// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { builtInCatalog } from "../../src/catalog/catalog.ts"
import { recordActive } from "../../src/conf/active.ts"
import { canBeDefaultLlm, ineligible } from "../../src/conf/conf.ts"
import { cloneConfig, type Config } from "../../src/store/config.ts"
import {
  LOCAL_PATH_IMPORTS_KEY,
  MAX_CONNECTIONS_KEY,
  PRIVATE_IMPORTS_KEY,
  WEB_SEARCH_KEY,
  WEB_SEARCH_SECRET_KEY
} from "../../src/store/settings.ts"
import { type Cli, sandbox } from "./harness.ts"
import { tinyChat } from "./models.ts"

const box = sandbox()

const saved = (cli: Cli) => cli.store((st) => st.loadConfig())
const setting = (cli: Cli, key: string) => cli.store((st) => st.setting(key))
const toml = (content: string) => `--config ${box.write("configure.toml", content)}`

const [a, b] = builtInCatalog()
  .all()
  .filter((s) => s.kind === "llm" && canBeDefaultLlm(s) && ineligible(s, false) === "")
  .map((s) => s.modelId) as [string, string]

test("every setting flag reaches the saved configuration, over the --config file", async () => {
  const cli = await box.root()
  const file = toml(
    'gatewayHost = "127.0.0.3"\ngatewayPort = 18009\nllmHost = "127.0.0.5"\nllmPort = 18010\n[memory.systemReserve]\npercent = 30\nminimumGb = 4\n'
  )
  await cli.ok(
    [
      `configure --no-create-key ${file} --host 127.0.0.2 --llm-host 127.0.0.6 --stt-host 127.0.0.4 --stt-port 18003`,
      "--ctx-mode explicit --ctx-size 4096 --parallel 2 --hf-token hf_flag",
      "--otel-endpoint http://127.0.0.1:4318 --otel-headers x-a=1 --otel-sample-ratio 25",
      `--llm-models ${a},${b} --active-llm ${a} --default-llm-models ${b},${a}`
    ].join(" ")
  )
  expect(await saved(cli)).toMatchObject({
    ...{ gatewayHost: "127.0.0.2", gatewayPort: 18009, llmHost: "127.0.0.6", llmPort: 18010 },
    ...{ sttHost: "127.0.0.4", sttPort: 18003, ctxMode: "explicit", ctxSize: 4096, parallel: "2", hfToken: "hf_flag" },
    ...{ otelEndpoint: "http://127.0.0.1:4318", otelHeaders: "x-a=1", otelSampleRatio: 25 },
    systemReserve: { percent: 30, minimumGb: 4 },
    active: { llm: a },
    defaultLlms: [b, a]
  })
  // One default is also the active model; two or more leave it alone.
  await cli.ok(`configure --no-create-key --default-llm-models ${b}`)
  expect(await saved(cli)).toMatchObject({ active: { llm: b } })
})

test("configure says when the context has no room for the requests asked for", async () => {
  const cli = await box.root()
  const small = "configure --no-create-key --ctx-mode explicit --ctx-size 4096"
  expect((await cli.run(`${small} --parallel 4`)).out).toContain("At most 2 of 4 parallel requests will run at once.")
  expect((await cli.run(`${small} --parallel 2`)).out).not.toContain("will run at once")
})

test.each([
  ["--llm-models no-such-model", "Invalid llm model ids: no-such-model"],
  ["--parallel 9", "Invalid parallel value: 9"],
  ["--max-connections abc", "max-connections"],
  ["--import-deadline-hours 0", "--import-deadline-hours must be from 1"],
  ["--web-search ftp://x", "Give the address SearXNG opens at"],
  ["port = ", "Invalid TOML configuration: "],
  ['colour = "red"', "colour: Unrecognized key"]
])("configure with %s is bad input and writes nothing", async (given, want) => {
  const cli = await box.root()
  const before = await saved(cli)
  const flags = given.startsWith("--") ? given : toml(given)
  await cli.refused(want, `configure --no-create-key --port 12345 --allow-private-imports ${flags}`)
  expect(await saved(cli)).toEqual(before)
  expect(await setting(cli, PRIVATE_IMPORTS_KEY)).toBeUndefined()
})

test("a model from the root's own catalog can be selected", async () => {
  const cli = await box.root()
  await tinyChat(cli.dir, "tiny-chat")
  await cli.ok(`configure --no-create-key --llm-models ${a},tiny-chat --active-llm tiny-chat`)
  expect(await saved(cli)).toMatchObject({ selected: { llm: [a, "tiny-chat"] }, active: { llm: "tiny-chat" } })
})

test("an unknown model id doesn't make a root", async () => {
  const cli = box.noRoot()
  await cli.refused("Invalid llm model ids: no-such-model", "configure --llm-models no-such-model")
  expect(existsSync(cli.dir)).toBe(false)
})

test("a configure that fails partway saves nothing", async () => {
  const cli = await box.root()
  const before = await saved(cli)
  const audited = cli.audit().length
  const db = new Database(cli.db)
  db.run(
    `CREATE TRIGGER refuse_private BEFORE INSERT ON settings WHEN NEW.key = '${PRIVATE_IMPORTS_KEY}' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
  )
  db.close()
  await cli.fails("", "configure --no-create-key --ctx-size 4096 --max-connections 7 --allow-private-imports")
  expect(await saved(cli)).toEqual(before)
  expect(await setting(cli, MAX_CONNECTIONS_KEY)).toBeUndefined()
  expect(cli.audit().length).toBe(audited)
})

test.each([
  ["allow-private-imports", PRIVATE_IMPORTS_KEY],
  ["allow-local-path-imports", LOCAL_PATH_IMPORTS_KEY]
])("turning %s on or off is audited, once per change", async (flag, setting) => {
  const cli = await box.root()
  const changes = async (args: string) => {
    const before = cli.audit().length
    await cli.ok(`configure --no-create-key ${args}`)
    return cli
      .audit()
      .slice(before + 1)
      .map((r) => r.attributes)
  }
  const changed = (value: string) => [expect.objectContaining({ action: "set-setting", setting, value })]
  expect(await changes(`--no-${flag}`)).toEqual([]) // unset is off
  expect(await changes(`--${flag}`)).toEqual(changed("on"))
  expect(await changes(`--${flag}`)).toEqual([])
  expect(await changes("")).toEqual([])
  expect(await changes(`--no-${flag}`)).toEqual(changed("off"))
})

test("web search is turned on and off, and the audit doesn't say where its service is", async () => {
  const cli = await box.root()
  const from = cli.audit().length
  await cli.ok("configure --no-create-key --web-search http://192.168.1.20:8080/")
  expect(await setting(cli, WEB_SEARCH_KEY)).toBe("http://192.168.1.20:8080")
  await cli.ok("configure --no-create-key")
  expect(await setting(cli, WEB_SEARCH_KEY)).toBe("http://192.168.1.20:8080")
  // Turning it off doesn't take the sign-in settings.
  writeFileSync(join(cli.dir, "ui-access.json"), "{")
  await cli.ok("configure --no-create-key --web-search=")
  expect(await setting(cli, WEB_SEARCH_KEY)).toBe("")
  const lines = cli.audit().slice(from)
  expect(lines.map((l) => l.attributes.action)).toEqual(["configure", "save", "configure", "configure", "clear"])
  expect(JSON.stringify(lines)).not.toContain("192.168")
})

test("another search service is tried, saved, changed and shown from a terminal, and never its key", async () => {
  const cli = await box.root()
  const from = cli.audit().length
  let wanted = "planted-key-1"
  const service = box.server((r) =>
    r.headers.get("authorization") === `Bearer ${wanted}`
      ? { results: [{ url: "https://ferry.example/", title: "Ferry\x1b[2K", snippet: "Hourly" }] }
      : new Response("", { status: 401 })
  )
  const kept = { service: "other", address: service.url + "/s", results_at: "results", url_field: "url", has_key: true }
  process.env["SEARCH_KEY"] = wanted
  const set = ["web-search set --service other --key-env SEARCH_KEY --address", kept.address] as const
  const said = await cli.ok(...set)
  expect(said).toContain("It works: 1 result for")
  expect(said).not.toContain("\x1b")
  expect(await cli.json("web-search show")).toMatchObject({ ...kept, per_day: 100, sent_today: 1 })

  // Another address isn't sent the key, and doesn't turn it into a SearXNG.
  const asked = service.asked.length
  await cli.refused("add --service searxng", "web-search set --address", service.url + "/elsewhere")
  expect(service.asked).toHaveLength(asked)
  // A new key, and nothing else of it.
  wanted = process.env["SEARCH_KEY"] = "planted-key-2"
  await cli.fails("refused the key (401)", "web-search test")
  await cli.ok("web-search set --key-env SEARCH_KEY --per-day 0")
  expect(await cli.json("web-search show")).toMatchObject({ ...kept, per_day: 0 })
  expect(said + (await cli.ok("web-search show")) + JSON.stringify(cli.audit())).not.toContain("planted")
  const { unreadable, encrypted } = await cli.json("secrets status")
  expect([unreadable, encrypted]).toEqual([[], 1])

  await cli.ok("configure --no-create-key --web-search http://192.168.1.20:8080")
  expect(await cli.json("web-search show")).toMatchObject({ service: "searxng", address: "http://192.168.1.20:8080" })
  expect(await setting(cli, WEB_SEARCH_SECRET_KEY)).toBeUndefined()
  const keyed = await cli.refused("SearXNG takes no key", "web-search set --key-env SEARCH_KEY --address", kept.address)
  expect(keyed.out).not.toContain("add --service searxng")
  await cli.ok("web-search off")
  expect(await cli.json("web-search show")).toMatchObject({ address: null })
  const actions = cli
    .audit()
    .slice(from)
    .map((l) => l.attributes.action)
  expect(actions).toEqual(["save", "save", "configure", "save", "clear"])
})

test("a search service isn't saved over what was saved while it was tried", async () => {
  const cli = await box.root()
  let meanwhile = async () => {}
  const service = box.server(async () => {
    await meanwhile()
    return { results: [{ url: "https://ferry.example/", title: "Ferry" }] }
  })
  process.env["SEARCH_KEY"] = "planted-key-1"
  const set = ["web-search set --service other --key-env SEARCH_KEY --address", service.url + "/s"] as const
  await cli.ok(...set)
  meanwhile = () => cli.store((st) => st.setSetting(WEB_SEARCH_KEY, "http://192.168.1.20:8080"))
  await cli.fails("Run local-base web-search show to see it", "web-search set --per-day 5")
  expect(await setting(cli, WEB_SEARCH_KEY)).toBe("http://192.168.1.20:8080")
})

test("a search service that gives no public page isn't said to work", async () => {
  const cli = await box.root()
  const service = box.server(() => ({ results: [{ url: "http://127.0.0.1/", title: "Here" }] }))
  const said = await cli.ok("web-search test --service other --address", service.url + "/s")
  expect(said).toContain("no public web page was found")
  expect(said).not.toContain("It works")
})

test.skipIf(process.getuid?.() === 0)("a root this account can't make is refused with why", async () => {
  const parent = box.path()
  mkdirSync(parent, { mode: 0o500 })
  box.cleanup(() => chmodSync(parent, 0o700))
  const dir = join(parent, "root")
  await box.cliAt(dir).fails(`This account isn't allowed to use ${dir}. Check who owns it`, "init")
})

test("models activated at once are all saved and in force", async () => {
  const cli = await box.root()
  const want = { llm: "model-a", stt: "model-b", tts: "model-c", image: "model-d", video: "model-e" }
  await cli.store((st) =>
    Effect.gen(function* () {
      let config = cloneConfig(yield* st.loadConfig())
      const running = { config: () => config, setConfig: (next: Config) => void (config = next) }
      const activations = Object.entries(want).map(([kind, id]) => recordActive(cli.dir, st, running, kind, id))
      yield* Effect.all(activations, { concurrency: "unbounded" })
      expect((yield* st.loadConfig()).active).toEqual(want)
      expect(config.active).toEqual(want)
    })
  )
})
