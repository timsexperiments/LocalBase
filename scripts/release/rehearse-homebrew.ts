// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Installs a release's archive with Homebrew from a tap made here, checks the formula, and removes both.
 *   bun scripts/release/rehearse-homebrew.ts DIST [PORT]
 *
 * DIST holds what `build.sh finish` made. It refuses to run where local-base is installed with Homebrew.
 */
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

const repo = resolve(import.meta.dir, "../..")
const [dist, port = "26030"] = process.argv.slice(2)
if (dist === undefined) throw new Error("usage: rehearse-homebrew.ts DIST [PORT]")

const TAP = "localbase-rehearsal/tap"
const FORMULA = `${TAP}/local-base`
const RELEASES = "https://github.com/timsexperiments/LocalBase/releases/download"

const work = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lb-homebrew.")))
const tap = join(work, "tap")
const env = {
  ...process.env,
  HOME: join(work, "home"),
  XDG_CONFIG_HOME: join(work, "config"),
  LOCALBASE_ROOT: join(work, "root"),
  HOMEBREW_CACHE: join(work, "cache"),
  HOMEBREW_NO_ANALYTICS: "1",
  HOMEBREW_NO_AUTOREMOVE: "1",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  HOMEBREW_NO_INSTALL_CLEANUP: "1"
}

const output = (...cmd: ReadonlyArray<string>) =>
  Bun.spawnSync([...cmd], { env })
    .stdout.toString()
    .trim()
const run = async (...cmd: ReadonlyArray<string>) => {
  console.log(`== ${cmd.join(" ")}`)
  const code = await Bun.spawn([...cmd], { env, stdout: "inherit", stderr: "inherit" }).exited
  if (code !== 0) throw new Error(`${cmd.join(" ")} ended with status ${code}`)
}

const makeTap = async () => {
  fs.cpSync(join(repo, "packaging/homebrew/tap"), tap, { recursive: true })
  fs.mkdirSync(join(tap, "Formula"))
  const formula = fs.readFileSync(join(dist, "local-base.rb"), "utf8")
  fs.writeFileSync(join(tap, "Formula/local-base.rb"), formula.replaceAll(RELEASES, `http://127.0.0.1:${port}`))
  const git = (...args: ReadonlyArray<string>) => run("git", "-C", tap, ...args)
  await git("init", "-q", "-b", "main")
  await git("add", ".")
  await git(
    ...["-c", "user.name=rehearsal", "-c", "user.email=rehearsal@localhost", "-c", "commit.gpgsign=false"],
    ...["commit", "-q", "-m", "Rehearse"]
  )
}

const prefix = output("brew", "--prefix")
if (prefix === "") throw new Error("Homebrew is missing")
if (fs.existsSync(join(prefix, "Cellar/local-base"))) throw new Error("local-base is already installed with Homebrew")
if (output("brew", "tap").split("\n").includes(TAP))
  throw new Error(`${TAP} is left from an earlier run: brew untap it`)
const developer = output("brew", "developer", "state").includes("is enabled")

for (const dir of [env.HOME, env.XDG_CONFIG_HOME]) fs.mkdirSync(dir)
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(port),
  fetch: ({ url }) => new Response(Bun.file(join(dist, basename(new URL(url).pathname))))
})
try {
  await makeTap()
  await run("brew", "tap", TAP, tap)
  await run("brew", "install", FORMULA)
  await run("brew", "test", FORMULA)
  await run("brew", "style", FORMULA)
  await run("brew", "audit", "--strict", FORMULA)
} finally {
  if (fs.existsSync(join(prefix, "Cellar/local-base"))) await run("brew", "uninstall", FORMULA)
  if (output("brew", "tap").split("\n").includes(TAP)) await run("brew", "untap", TAP)
  if (!developer) await run("brew", "developer", "off")
  await server.stop(true)
  fs.rmSync(work, { recursive: true, force: true })
}
console.log("The formula installs, runs and passes Homebrew's checks.")
