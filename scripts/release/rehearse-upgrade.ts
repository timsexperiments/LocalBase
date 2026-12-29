// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Upgrades, breaks, kills, rolls back, backs up and restores a compiled LocalBase, as its user would.
 *   bun scripts/release/rehearse-upgrade.ts [PORT]
 *
 * The builds trust a signing key made for this run. Everything is in .scratch, apart from a launchd service
 * named after the root there, which is removed at the end. Without launchd, it skips the running gateway.
 * It uses PORT and the three after it.
 */
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import { assetArchive, assetBinary, fileSHA256, PREVIOUS_SUFFIX, thisPlatform } from "../../src/upgrade/upgrade.ts"
import { ensureFakeBackend } from "../../test/fixture.ts"

const repo = resolve(import.meta.dir, "../..")
const scratch = join(repo, ".scratch/upgrade-rehearsal")
const releases = join(scratch, "releases")
const install = join(scratch, "bin")
const root = join(scratch, "root")
const installed = join(install, "local-base")
const { goos, goarch } = thisPlatform()
const archive = assetArchive(goos, goarch)
const [port = 26020] = process.argv.slice(2).map(Number)
const gatewayPort = port + 1
const releaseServer = `http://127.0.0.1:${port}`
const hasService = process.platform === "darwin"
const CHAT_MODEL = "rehearsal"

let failures = 0
const check = (what: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failures++
  console.log(`${ok ? "ok    " : "FAILED"} ${what}${ok ? "" : `\n${String(detail)}`}`)
}

// ---- the program under test ---------------------------------------------------------------------

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(LOCALBASE|OTEL|HF)_/.test(name))),
  LOCALBASE_RELEASE_URL: releaseServer,
  LOCALBASE_RELEASE_API_URL: `${releaseServer}/latest`
}

const start = (args: ReadonlyArray<string>, dir = root) =>
  Bun.spawn([installed, "--root", dir, "--non-interactive", ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true
  })

const localBaseOn = async (dir: string, ...args: ReadonlyArray<string>) => {
  const p = start(args, dir)
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out, output: out + err }
}
const localBase = (...args: ReadonlyArray<string>) => localBaseOn(root, ...args)

const must = async (...args: ReadonlyArray<string>) => {
  const r = await localBase(...args)
  if (r.code !== 0) throw new Error(`local-base ${args.join(" ")}: ${r.output}`)
  return r.out
}

/** Runs a command until it prints `line`, then signals its process group. */
const signalAt = async (line: string, delayMs: number, signal: NodeJS.Signals, ...args: ReadonlyArray<string>) => {
  const p = start(args)
  let seen = ""
  for await (const chunk of p.stdout) {
    seen += new TextDecoder().decode(chunk)
    if (seen.includes(line)) break
  }
  await Bun.sleep(delayMs)
  if (p.exitCode === null) process.kill(-p.pid, signal)
  await p.exited
}

const versionOf = (binary: string) => Bun.spawnSync([binary, "--version"]).stdout.toString().trim()

const runningVersion = async (waitMs = 20_000): Promise<string> => {
  for (const deadline = Date.now() + waitMs; ; await Bun.sleep(100)) {
    try {
      const health: unknown = await (await fetch(`http://127.0.0.1:${gatewayPort}/health`)).json()
      if (typeof health === "object" && health !== null && "version" in health) return String(health.version)
    } catch {
      if (Date.now() > deadline) return "nothing"
    }
  }
}

const leftovers = () => fs.readdirSync(install).filter((name) => name.startsWith(".") || name.endsWith(".tmp"))

const reset = async (version: string) => {
  if (hasService) await must("stop")
  fs.rmSync(install, { recursive: true, force: true })
  fs.mkdirSync(install, { recursive: true })
  fs.copyFileSync(join(scratch, version), installed)
  if (!hasService) return
  await must("start")
  await runningVersion()
}

// ---- releases -----------------------------------------------------------------------------------

const releaseKey = generateKeyPairSync("ed25519")
const strangersKey = generateKeyPairSync("ed25519")
const KEY_ID = "rehearsal"

/** Compiles a version, or one whose `restart` fails, which is a version that can't start. */
const build = (version: string, canStart = true) => {
  const entry = canStart ? join(repo, "src/main.ts") : join(scratch, "cannot-start.ts")
  if (!canStart) {
    const main = JSON.stringify(join(repo, "src/main.ts"))
    fs.writeFileSync(entry, `if (process.argv.includes("restart")) process.exit(1)\nawait import(${main})\nexport {}\n`)
  }
  const publicKey = releaseKey.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64")
  const defines = {
    LOCALBASE_BUILD_VERSION: version,
    LOCALBASE_BUILD_COMMIT: "rehearsal",
    LOCALBASE_TEST_KEY: `${KEY_ID}:${publicKey}`
  }
  const built = Bun.spawnSync(
    [
      process.execPath,
      "build",
      entry,
      join(repo, "src/gateway/runs/storeWorker.ts"),
      "--compile",
      "--minify",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      ...Object.entries(defines).flatMap(([name, value]) => ["--define", `${name}=${JSON.stringify(value)}`]),
      "--outfile",
      join(scratch, version)
    ],
    { cwd: repo }
  )
  if (built.exitCode !== 0) throw new Error(built.stderr.toString())
}

const publish = (version: string, binary = join(scratch, version)) => {
  const dir = join(releases, `v${version}`)
  fs.mkdirSync(dir, { recursive: true })
  const name = assetBinary(goos, goarch)
  fs.copyFileSync(binary, join(dir, name))
  const pack = archive.endsWith(".zip") ? ["zip", "-q1", archive, name] : ["tar", "-czf", archive, name]
  if (Bun.spawnSync(pack, { cwd: dir }).exitCode !== 0) throw new Error(`could not make ${archive}`)
  fs.rmSync(join(dir, name))
  fs.writeFileSync(join(dir, "checksums.txt"), `${fileSHA256(join(dir, archive))}  ${archive}\n`)
}

const signature = (body: string, id: string, key: KeyObject) =>
  `${id} ${sign(null, Buffer.from(body), key).toString("base64")}\n`

interface Release {
  readonly latest: string
  readonly checksums?: (genuine: string) => string
  readonly signature?: (checksums: string) => string
  readonly archive?: (genuine: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>
}
let release: Release = { latest: "0.2.1" }

const stalled = (genuine: Uint8Array) =>
  new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(genuine.subarray(0, genuine.length >> 1)) })

const serveReleases = () =>
  Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === "/latest") return Response.json({ tag_name: `v${release.latest}`, html_url: releaseServer })
      const dir = join(releases, `v${release.latest}`)
      const genuine = fs.readFileSync(join(dir, "checksums.txt"), "utf8")
      const checksums = release.checksums?.(genuine) ?? genuine
      if (pathname.endsWith("/checksums.txt")) return new Response(checksums)
      if (pathname.endsWith(".sig")) {
        return new Response(release.signature?.(checksums) ?? signature(checksums, KEY_ID, releaseKey.privateKey))
      }
      const body = new Uint8Array(fs.readFileSync(join(dir, archive)))
      return new Response(release.archive?.(body) ?? body)
    }
  })

// ---- scenarios ----------------------------------------------------------------------------------

/** A root with a chat model that the fake backend serves, so smoke passes. */
const setUpRoot = async () => {
  await must("init")
  const json = (path: string, value: unknown) => {
    fs.mkdirSync(join(root, path, ".."), { recursive: true, mode: 0o700 })
    fs.writeFileSync(join(root, path), JSON.stringify(value), { mode: 0o600 })
  }
  const weights = Buffer.alloc(4096)
  const file = join(root, "models/llm/rehearsal.gguf")
  fs.writeFileSync(file, weights)
  json("catalog-feed.json", { url: null })
  json("catalog.d/rehearsal.json", {
    modelId: CHAT_MODEL,
    displayName: "Rehearsal",
    kind: "llm",
    provider: "Rehearsal",
    family: "Rehearsal",
    version: "1",
    size: "1B",
    quant: "Q4_K_M",
    storageGb: 0.01,
    source: "https://huggingface.co/rehearsal/rehearsal",
    repositoryRevision: "0".repeat(40),
    artifacts: [
      {
        sourcePath: "rehearsal.gguf",
        filename: "rehearsal.gguf",
        expectedSizeBytes: weights.length,
        sha256: createHash("sha256").update(weights).digest("hex"),
        role: "primary"
      }
    ],
    inputModalities: ["text"],
    outputModalities: ["text"],
    contextWindowTokens: 4096,
    capabilities: ["text-generation"],
    commercialStatus: "open",
    catch: "Not a model.",
    notes: "Not a model."
  })
  json("backends.d/rehearsal.json", {
    schema: "localbase.backend/v1",
    id: "rehearsal",
    name: "Rehearsal",
    engine: "fake",
    adapter: "llama-server/v1",
    tasks: ["chat"],
    capabilities: [],
    formats: ["gguf"],
    architectures: { supported: ["llama"] },
    platforms: [{ os: process.platform, arch: process.arch, accelerator: "cpu" }],
    automatic: false,
    launch: { command: ensureFakeBackend(), args: [] }
  })
  const settings = join(scratch, "settings.toml")
  fs.writeFileSync(
    settings,
    (await must("config", "show"))
      .replace(/^port = .*/m, `port = ${gatewayPort}`)
      .replace(/^llmPort = .*/m, `llmPort = ${gatewayPort + 1}`)
      .replace(/^sttPort = .*/m, `sttPort = ${gatewayPort + 2}`)
      .replace(/^allowExperimental = .*/m, "allowExperimental = true")
      .replace(/^(selected\w+) = .*/gm, "$1 = []")
      .replace(/^(active\w+) = .*/gm, '$1 = ""')
      .replace(/^selectedLlmModels = .*/m, `selectedLlmModels = ["${CHAT_MODEL}"]`)
      .replace(/^activeLlmModel = .*/m, `activeLlmModel = "${CHAT_MODEL}"`)
  )
  await must("config", "apply", "--file", settings, "--restart", "never")
  await must("models", "backend", CHAT_MODEL, "--set", "rehearsal")
}

const upgradesAndGoesBack = async () => {
  await reset("0.2.0")
  const up = await localBase("upgrade", "--yes")
  check("upgrade", up.code === 0 && versionOf(installed) === "0.2.1", up.output)
  if (hasService) check("the gateway runs the new version", (await runningVersion()) === "0.2.1")
  const back = await localBase("upgrade", "rollback")
  check("rollback", back.code === 0 && versionOf(installed) === "0.2.0", back.output)
  if (hasService) check("the gateway runs the old version", (await runningVersion()) === "0.2.0")
}

const refusesABadRelease = async () => {
  const flipped = (genuine: Uint8Array<ArrayBuffer>) => genuine.map((byte, i) => (i === 1000 ? byte ^ 0xff : byte))
  const cases: Record<string, Release> = {
    "a signature over something else": {
      latest: "0.2.1",
      signature: () => signature("else", KEY_ID, releaseKey.privateKey)
    },
    "an unknown key": { latest: "0.2.1", signature: (sums) => signature(sums, "stranger", strangersKey.privateKey) },
    "a corrupted archive": { latest: "0.2.1", archive: flipped },
    "a truncated archive": { latest: "0.2.1", archive: (genuine) => genuine.subarray(0, genuine.length >> 1) },
    "a wrong checksum": { latest: "0.2.1", checksums: (genuine) => genuine.replace(/^\w+/, "0".repeat(64)) },
    "no build for this platform": { latest: "0.2.1", checksums: (genuine) => genuine.replace(archive, "other.zip") },
    "another architecture": { latest: "0.2.9" },
    "an older version": { latest: "0.1.9" }
  }
  const state = async () =>
    [
      fileSHA256(installed),
      fileSHA256(installed + PREVIOUS_SUFFIX),
      fs.readdirSync(install),
      await runningVersion(0)
    ].join()
  const before = await state()
  for (const [name, bad] of Object.entries(cases)) {
    release = bad
    const r = await localBase("upgrade", "--yes")
    const refused = r.code === 1 && r.output.includes("Nothing was changed")
    check(`refuses ${name}`, refused && (await state()) === before, r.output)
  }
  release = { latest: "0.2.1" }
}

const survivesBeingKilled = async () => {
  for (const [line, delayMs] of [
    ["Downloading", 100],
    ["Stopping", 100],
    ["Restarting", 0],
    ["Restarting", 100],
    ["Running smoke", 0]
  ] as const) {
    await reset("0.2.0")
    release = { latest: "0.2.1", ...(line === "Downloading" ? { archive: stalled } : {}) }
    await signalAt(line, delayMs, "SIGKILL", "upgrade", "--yes", "--force")
    release = { latest: "0.2.1" }
    const works = ["0.2.0", "0.2.1"].includes(versionOf(installed))
    const next = await localBase("upgrade", "--yes", "--force")
    const recovered = next.code === 0 && (await runningVersion()) === "0.2.1"
    check(`killed ${delayMs} ms after "${line}", the next upgrade recovers`, works && recovered, next.output)
  }
  await reset("0.2.0")
  await signalAt("Stopping", 50, "SIGINT", "upgrade", "--yes")
  check("Ctrl-C during the swap leaves a running gateway", (await runningVersion()) === "0.2.1")
  check("nothing is left beside the executable", leftovers().length === 0, leftovers())
}

const rollsBackAVersionThatCannotStart = async () => {
  await reset("0.2.0")
  release = { latest: "0.2.2" }
  const r = await localBase("upgrade", "--yes")
  release = { latest: "0.2.1" }
  const rolledBack = r.code === 1 && r.output.includes("rolled back") && (await runningVersion()) === "0.2.0"
  check("a version that can't start is rolled back", rolledBack, r.output)
}

const backsUpAndRestores = async () => {
  const backup = join(scratch, "settings.lbbackup")
  const key = /lb_[\w-]+/.exec(await must("keys", "create", "--name", "rehearsal"))?.[0] ?? ""
  const made = await localBase("backup", "--output", backup)
  const isPrivate = made.code === 0 && (fs.statSync(backup).mode & 0o777) === 0o600
  check("backup, private to its owner", isPrivate, made.output)
  const contents = Buffer.from(Bun.gunzipSync(fs.readFileSync(backup)))
  check("a backup holds no API key", key !== "" && !contents.includes(key))
  const settings = async () => await must("config", "show")
  const saved = await settings()

  if (hasService) {
    const refused = await localBase("restore", "--replace", "--yes", backup)
    check(
      "restore refuses a running gateway",
      refused.code === 1 && (await runningVersion(0)) !== "nothing",
      refused.output
    )
    await must("stop")
  }
  const changeSettings = () => must("configure", "--defaults", "--ctx-size", "4096", "--no-create-key")
  await changeSettings()
  const changed = await settings()

  const damaged = join(scratch, "damaged.lbbackup")
  const bytes = fs.readFileSync(backup)
  bytes.writeUInt8(bytes.readUInt8(bytes.length >> 1) ^ 0xff, bytes.length >> 1)
  fs.writeFileSync(damaged, bytes, { mode: 0o600 })
  const refused = await localBase("restore", "--replace", "--yes", damaged)
  const saysDamaged = refused.code === 1 && /damaged|checksum/.test(refused.output)
  check("restore refuses a damaged backup", saysDamaged && (await settings()) === changed, refused.output)

  const journal = join(root, ".restore-journal.json")
  for (let tries = 0; tries < 5 && !fs.existsSync(journal); tries++) {
    await changeSettings()
    const restoring = start(["restore", "--replace", "--yes", backup])
    while (!fs.existsSync(journal) && restoring.exitCode === null) await Bun.sleep(1)
    if (restoring.exitCode === null) process.kill(-restoring.pid, "SIGKILL")
    await restoring.exited
  }
  const status = await localBase("status")
  check("a killed restore stops other commands", status.output.includes("did not finish"), status.output)
  await must("restore", "--undo")
  check("undo puts the settings back", (await settings()) === changed)

  await must("restore", "--replace", "--yes", backup)
  const model = fs.existsSync(join(root, "models/llm/rehearsal.gguf"))
  check("restore into the same root keeps its models", model && (await settings()) === saved)
  if (hasService) {
    await must("start")
    await runningVersion()
    const smoke = await localBase("smoke")
    check("the restored gateway answers a chat", smoke.code === 0, smoke.output)
  }

  const other = join(scratch, "other-root")
  const elsewhere = await localBaseOn(other, "restore", "--yes", backup)
  const names = await localBaseOn(other, "keys", "list")
  check("restore into a new root", elsewhere.code === 0 && names.output.includes("rehearsal"), elsewhere.output)

  const password = join(scratch, "backup-password")
  const encrypted = join(scratch, "encrypted.lbbackup")
  fs.writeFileSync(password, "a rehearsal's password\n", { mode: 0o600 })
  await must("backup", "--output", encrypted, "--password-file", password)
  const third = join(scratch, "third-root")
  const without = await localBaseOn(third, "restore", "--yes", encrypted)
  check(
    "an encrypted backup needs its password",
    without.code === 1 && without.output.includes("is encrypted"),
    without.output
  )
  const opened = await localBaseOn(third, "restore", "--yes", "--password-file", password, encrypted)
  const back = await localBaseOn(third, "keys", "list")
  check("its password restores it", opened.code === 0 && back.output.includes("rehearsal"), opened.output)
}

const cleanUp = async () => {
  if (fs.existsSync(installed) && fs.existsSync(root)) {
    if (fs.existsSync(join(root, ".restore-journal.json"))) await localBase("restore", "--undo")
    const removed = await localBase("uninstall", "--yes")
    if (removed.code !== 0) throw new Error(`could not remove ${root} and its service: ${removed.output}`)
  }
  fs.rmSync(scratch, { recursive: true, force: true })
}

await cleanUp()
fs.mkdirSync(install, { recursive: true, mode: 0o700 })
const server = serveReleases()
try {
  build("0.2.0")
  build("0.2.1")
  build("0.2.2", false)
  for (const version of ["0.2.0", "0.2.1", "0.2.2"]) publish(version)
  const foreign = join(scratch, "foreign")
  fs.writeFileSync(foreign, Buffer.from("\x7fELF of no architecture this computer has"))
  publish("0.2.9", foreign)
  publish("0.1.9", foreign)

  fs.copyFileSync(join(scratch, "0.2.0"), installed)
  await setUpRoot()
  await upgradesAndGoesBack()
  await refusesABadRelease()
  if (hasService) {
    await survivesBeingKilled()
    await rollsBackAVersionThatCannotStart()
  } else console.log("skipped the steps that need launchd")
  await backsUpAndRestores()
} finally {
  await server.stop(true)
  await cleanUp()
}
if (failures > 0) {
  console.error(`${failures} failed`)
  process.exit(1)
}
