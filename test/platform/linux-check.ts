// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Takes local-base through a Linux user's journey in disposable containers: install, first run, the systemd
 * user service, crash, reboot, upgrade, rollback, uninstall, and what it says when something is missing.
 *
 *   bun test/platform/linux-check.ts [ubuntu|debian|fedora ...] [--arch arm64|x64] [--models]
 *
 * It needs Docker and publishes no ports. The releases are built here and signed with a throwaway key.
 * --models needs x64, downloads about 1 GB inside the container, and runs a transcription and an embedding.
 */
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { wav } from "../browser/wav.ts"
import { ARCHES, type Arch, buildReleases, current, next } from "./linux-check/releases.ts"

const DISTROS = ["ubuntu", "debian", "fedora"] as const
const USER = "lb"
const HOME = `/home/${USER}`
const PORT = 2273
const RELEASES = "http://127.0.0.1:26999"
const INSTALL = `LOCALBASE_RELEASE_URL=${RELEASES}/v${current} sh /releases/install.sh`
const TRANSCRIBED = "whisper-base-q8_0"
const EMBEDDED = "qwen3-embedding-0.6b-q8_0"

interface Result {
  readonly ok: boolean
  readonly output: string
}

const run = (cmd: ReadonlyArray<string>): Result => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([...cmd])
  return { ok: exitCode === 0, output: `${stdout}${stderr}`.trim() }
}

const must = (cmd: ReadonlyArray<string>): string => {
  const { ok, output } = run(cmd)
  if (!ok) throw new Error(`${cmd.join(" ")}\n${output}`)
  return output
}

let failures = 0
const check = (what: string, passed: boolean, detail = "") => {
  console.log(`${passed ? "ok  " : "FAIL"} ${what}`)
  if (passed) return
  failures++
  if (detail !== "") console.log(detail.replace(/^/gm, "     | "))
}

class Container {
  private constructor(
    private readonly name: string,
    readonly arch: Arch
  ) {}

  static start(
    image: string,
    arch: Arch,
    releases: string,
    args: ReadonlyArray<string>,
    command: ReadonlyArray<string>
  ) {
    const name = `localbase-linux-check-${process.pid}-${crypto.randomUUID().slice(0, 8)}`
    const mounts = ["-v", `${releases}:/releases:ro`]
    must(["docker", "run", "-d", "--name", name, "--platform", platform(arch), ...mounts, ...args, image, ...command])
    return new Container(name, arch)
  }

  root(command: string): Result {
    return run(["docker", "exec", this.name, "sh", "-c", command])
  }

  user(command: string): Result {
    const path = `PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`
    return run([
      ...["docker", "exec", "-u", USER, "-w", HOME, "-e", `HOME=${HOME}`, "-e", path],
      ...["-e", `LOCALBASE_RELEASE_API_URL=${RELEASES}/latest.json`, this.name, "bash", "-c", `umask 0002; ${command}`]
    ])
  }

  reboot() {
    must(["docker", "restart", this.name])
    this.serveReleases()
  }

  serveReleases() {
    must(["docker", "exec", "-d", this.name, "busybox", "httpd", "-f", "-p", "127.0.0.1:26999", "-h", "/releases"])
  }

  /** The command succeeds, and prints `expected` when that is given. */
  succeeds(what: string, command: string, expected?: RegExp) {
    const r = this.user(command)
    check(what, r.ok && (expected === undefined || expected.test(r.output)), r.output)
    return r.output
  }

  /** The command fails, with words that tell a person what to do. */
  refuses(what: string, command: string, advice: RegExp) {
    const r = this.user(command)
    check(what, !r.ok && advice.test(r.output), r.output)
  }

  remove() {
    run(["docker", "rm", "-f", "-v", this.name])
  }
}

const platform = (arch: Arch) => `linux/${arch === "x64" ? "amd64" : "arm64"}`

const within = async (seconds: number, condition: () => boolean) => {
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await Bun.sleep(500)) {
    if (condition()) return true
  }
  return false
}

const health = (c: Container, port = PORT) => c.root(`curl -sf -m 2 http://127.0.0.1:${port}/health`)
const mainPid = (c: Container) => /pid (\d+)/.exec(c.user("local-base status").output)?.[1]

const serviceJourney = async (c: Container) => {
  c.refuses("start without a user manager says what to do", "local-base start", /enable-linger.*local-base serve/s)
  c.user("rm -r ~/.local/state/local-base/runtime")
  c.root(`loginctl enable-linger ${USER}`)
  await within(20, () => c.root("test -S /run/user/1000/bus").ok)
  c.root(`loginctl disable-linger ${USER} && systemctl start user@1000.service`)
  await within(20, () => c.root("test -S /run/user/1000/bus").ok)
  c.succeeds(
    "start waits, gives a sign-in link and mentions lingering",
    "local-base start",
    /enable-linger.*login\/once/s
  )
  c.root(`loginctl enable-linger ${USER}`)

  const saved = `local-base config show 2>/dev/null | sed 's/^port = ${PORT}$/port = ${PORT + 1}/' > next.toml`
  c.succeeds(
    "a change can wait for a restart",
    `${saved}; local-base config apply --file next.toml --restart never`,
    /Pending/
  )
  c.succeeds("restart", "local-base restart", /Gateway: ready/)
  check("the change applies", health(c, PORT + 1).ok)
  check(
    "a shell without XDG_RUNTIME_DIR shares the service's operation lock",
    c.user("test ! -e ~/.local/state/local-base/runtime").ok
  )
  c.succeeds(
    "change back",
    `local-base configure --non-interactive --port ${PORT} && local-base restart`,
    /Gateway: ready/
  )
  c.succeeds("logs", "local-base logs --limit 5", /INFO gateway/)
  c.succeeds("the journal", "XDG_RUNTIME_DIR=/run/user/1000 journalctl --user --no-pager -o cat", /gateway listening/)

  const before = mainPid(c)
  c.root(`kill -KILL ${before}`)
  check("a crashed gateway comes back", await within(30, () => health(c).ok && mainPid(c) !== before))
  c.reboot()
  check("a lingering service starts at boot", await within(60, () => health(c).ok))
}

const upgradeJourney = (c: Container) => {
  const files = `LOCALBASE_RELEASE_URL=${RELEASES}`
  c.succeeds("upgrade --check", `${files} local-base upgrade --check`, new RegExp(`v${next}`))
  c.succeeds("upgrade without a model", `${files} local-base upgrade --yes`, /Smoke was skipped/)
  check("the new version runs", health(c).output.includes(`"version":"${next}"`), health(c).output)
  c.succeeds("rollback", "local-base upgrade rollback", /Back on the previous version/)
  check("the old version runs", health(c).output.includes(`"version":"${current}"`), health(c).output)
}

const uninstallJourney = (c: Container) => {
  c.succeeds("stop", "local-base stop")
  check("the gateway is gone", !health(c).ok)
  c.user(`busybox httpd -p 127.0.0.1:${PORT} -h /releases`)
  c.succeeds("start with its port taken says where to look", "local-base start", /journalctl --user/)
  c.succeeds("uninstall", "local-base uninstall --yes")
  c.succeeds(
    "uninstall leaves only the executables and licenses",
    "find ~/.local ~/.config ~/.cache -type f 2>/dev/null | sort | tr '\\n' ' '",
    /^\S+bin\/local-base \S+bin\/local-base\.previous \S+LICENSE \S+THIRD_PARTY_NOTICES\.txt$/
  )
}

const modelJourney = (c: Container) => {
  const packages = c.root("command -v apt-get").ok
    ? {
        install: "apt-get update -qq && apt-get install -y -qq --no-install-recommends",
        openmp: "libgomp1",
        vulkan: "libvulkan1 mesa-vulkan-drivers"
      }
    : {
        install: "dnf install -y -q --setopt=install_weak_deps=False",
        openmp: "libgomp",
        vulkan: "vulkan-loader mesa-vulkan-drivers"
      }
  const small = "s/^percent = .*/percent = 1/;s/^minimumGb = .*/minimumGb = 0.1/"
  c.succeeds(
    "lower the reserve",
    `local-base config show 2>/dev/null | sed '${small}' > small.toml; local-base config apply --file small.toml`
  )
  c.succeeds("install a transcription model", `local-base models install ${TRANSCRIBED}`)
  c.succeeds("install an embedding model", `local-base models provision --task embeddings --model ${EMBEDDED} --apply`)
  c.user(
    "local-base keys create --name check | sed -n 's/^secret=//p' > key; (local-base serve > serve.log 2>&1 &); sleep 5"
  )
  const post = (path: string, body: string) =>
    `curl -s -m 300 -H "Authorization: Bearer $(cat key)" ${body} http://127.0.0.1:${PORT}/v1/${path}`
  const embed = post("embeddings", `-H 'Content-Type: application/json' -d '{"model":"${EMBEDDED}","input":"hello"}'`)
  if (!c.root("ldconfig -p | grep -q libgomp.so.1").ok) {
    c.succeeds("a missing library is named", embed, /libgomp\.so\.1.*install/)
    c.succeeds("doctor names it too", "local-base doctor", /libgomp\.so\.1.*install/)
    c.root(`${packages.install} ${packages.openmp}`)
  }
  c.succeeds("llama-server answers", embed, /"embedding":\[/)
  const transcribe = post("audio/transcriptions", `-F model=${TRANSCRIBED} -F file=@/releases/speech.wav`)
  c.succeeds("transcription without Vulkan says where to look", transcribe, /models backend/)
  c.root(`${packages.install} ${packages.vulkan}`)
  c.user(
    "kill -INT $(local-base status | sed -n 's/.*pid \\([0-9]*\\).*/\\1/p'); sleep 3; (local-base serve > serve.log 2>&1 &); sleep 5"
  )
  if (c.root("ldd --version | head -1 | grep -qE '2\\.(3[0-7]|2)'").ok) {
    c.succeeds("an older Linux is told it can't transcribe", transcribe, /needs a newer/)
  } else c.succeeds("whisper-server answers", transcribe, /"text":/)
}

const isolatedJourney = (image: string, arch: Arch, releases: string) => {
  const args = ["--network", "none", "--tmpfs", "/small:size=200m,mode=1777"]
  const c = Container.start(image, arch, releases, args, ["sleep", "infinity"])
  try {
    const local = `LOCALBASE_RELEASE_URL=file:///releases/v${current} sh /releases/install.sh`
    for (const tool of ["curl", "tar", "gzip", "awk"]) {
      const hidden = `mkdir -p tools; for f in /usr/bin/*; do ln -sf $f tools/; done; rm tools/${tool}`
      c.refuses(
        `the installer names a missing ${tool}`,
        `${hidden}; PATH=${HOME}/tools ${local}`,
        new RegExp(`${tool} is missing. Install`)
      )
    }
    c.refuses("the installer without a network", "sh /releases/install.sh", /Check your connection/)
    c.refuses(
      "the installer in a directory it can't write",
      `LOCALBASE_INSTALL_DIR=/opt/x ${local}`,
      /LOCALBASE_INSTALL_DIR/
    )
    c.succeeds("the installer", local)
    c.refuses("start without systemd", "local-base start", /doesn't run systemd.*local-base serve/s)
    c.succeeds(
      "saving a change without systemd",
      "local-base config show 2>/dev/null | sed 's/^percent = 15/percent = 14/' > a.toml; local-base config apply --file a.toml"
    )
    c.succeeds(
      "serving without systemd",
      `(local-base serve > serve.log 2>&1 &); sleep 5; curl -sf http://127.0.0.1:${PORT}/health`
    )
    c.refuses("a model without a network", `local-base models install ${TRANSCRIBED}`, /Reason: network/)
    c.refuses("upgrade without a network", "local-base upgrade --check", /could not reach GitHub|refused/)
    c.refuses("a data directory it can't write", "local-base --root /opt/data init", /isn't allowed to use \/opt\/data/)
    const fill = "local-base --root /small/data init; dd if=/dev/zero of=/small/fill bs=4k 2>/dev/null"
    c.refuses(
      "a full disk",
      `${fill}; timeout 20 local-base --root /small/data serve --port 24600 --runtime-port-base 24610`,
      /free some/i
    )
  } finally {
    c.remove()
  }
}

const journey = async (distro: string, arch: Arch, releases: string, models: boolean) => {
  console.log(`\n== ${distro} ${arch}`)
  const image = `localbase-linux-check:${distro}-${arch}`
  const context = join(import.meta.dir, "linux-check")
  must(["docker", "build", "-q", "--platform", platform(arch), "--target", distro, "-t", image, context])
  const args = ["--privileged", "--cgroupns=private", "--tmpfs", "/run", "--tmpfs", "/run/lock", "--tmpfs", "/tmp:exec"]
  const c = Container.start(image, arch, releases, args, [])
  try {
    // Booting empties /tmp, where the installer works.
    await within(30, () => /^(running|degraded)/.test(c.root("systemctl is-system-running").output))
    const systemd = c.root("systemctl is-active systemd-logind.service").ok
    c.serveReleases()
    c.succeeds("install", INSTALL, new RegExp(`Installed LocalBase ${current}`))
    c.succeeds("configure", `local-base configure --non-interactive --defaults`)
    c.succeeds("doctor", "local-base doctor", /RAM/)
    if (models) modelJourney(c)
    else if (systemd) {
      await serviceJourney(c)
      upgradeJourney(c)
      uninstallJourney(c)
    } else if (arch === process.arch) check("systemd is up", false)
    else console.log("skip the service: this distribution's systemd doesn't start under emulation")
  } finally {
    c.remove()
  }
  if (!models) isolatedJourney(image, arch, releases)
  must(["docker", "rmi", image])
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { arch: { type: "string", default: process.arch }, models: { type: "boolean", default: false } }
})
const arch = ARCHES.find((a) => a === values.arch)
const distros = positionals.length > 0 ? positionals : DISTROS
if (arch === undefined || distros.some((d) => !(DISTROS as ReadonlyArray<string>).includes(d))) {
  throw new Error(`usage: linux-check.ts [${DISTROS.join("|")} ...] [--arch ${ARCHES.join("|")}] [--models]`)
}
if (values.models && arch !== "x64")
  throw new Error("--models needs --arch x64: no runtime is packaged for Linux ARM64")

const work = fs.mkdtempSync(join(tmpdir(), "localbase-linux-check-"))
try {
  buildReleases(work, [arch])
  if (values.models) fs.writeFileSync(join(work, "speech.wav"), wav(2))
  for (const distro of distros) await journey(distro, arch, work, values.models)
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}
console.log(failures === 0 ? "\nAll passed." : `\n${failures} failed.`)
process.exit(failures === 0 ? 0 : 1)
