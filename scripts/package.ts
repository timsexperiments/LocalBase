// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join, posix, resolve } from "node:path"
import { createHash } from "node:crypto"
import pkg from "../package.json"
import { Version } from "../src/version/version.ts"

const targets = {
  "macos-arm64": "bun-darwin-arm64",
  "macos-x64": "bun-darwin-x64-baseline",
  "linux-arm64": "bun-linux-arm64",
  "linux-x64": "bun-linux-x64-baseline",
  "windows-x64": "bun-windows-x64-baseline"
}

export function runtimeNotices() {
  const root = resolve(import.meta.dir, "runtimes/release-notices")
  const native = join(root, "native")
  const names = readdirSync(native)
    .filter((name) => name.endsWith(".txt"))
    .sort()
  for (const required of [
    "Bun-MIT.txt",
    "LGPL-2.1-only.txt",
    "SOURCES.txt",
    "rust-crates-closure.txt",
    "rust-std.txt",
    "tinycc.txt",
    "boringssl.txt",
    "Unicode-License-v3.txt"
  ]) {
    if (!names.includes(required)) throw Error("Missing Bun notice: " + required)
  }
  const offer = readFileSync(join(root, "bun-" + Bun.version + ".txt"), "utf8")
  return [
    offer,
    ...names.map((name) => {
      const body = readFileSync(join(native, name), "utf8")
      if (!body.trim()) throw Error("Empty Bun notice: " + name)
      return name + "\n" + body
    })
  ].join("\n\n")
}

const notices = (metadata: string) => {
  const text = (file: string) => readFileSync(file, "utf8")
  const dependencies = [
    "effect",
    "@effect/platform-bun",
    "@effect/platform-node-shared",
    "@effect/sql-sqlite-bun",
    "ws"
  ]
  // Keep the release SBOM input identical to the set of runtime notices. The
  // compiler and other development tools do not ship in the archive.
  const store = (name: string, body: string) => {
    const dir = join(metadata, "node_modules", name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "package.json"), body)
  }
  store("bun", JSON.stringify({ name: "bun", version: Bun.version, license: "MIT" }))
  return [
    text("THIRD_PARTY_NOTICES.md"),
    "htmx\n" + text("assets/web/static/vendor/htmx-LICENSE"),
    "pdf.js\n" + text("assets/web/static/vendor/pdfjs-LICENSE"),
    "pdf.js, unpacking scans\n" + text("assets/web/static/vendor/pdfjs-scans-LICENSE"),
    "Character maps in pdf.js\n" + text("assets/web/static/vendor/pdfjs-cmaps-LICENSE"),
    "Figtree font\n" + text("assets/web/static/fonts/LICENSE-figtree.txt"),
    "Newsreader font\n" + text("assets/web/static/fonts/LICENSE-newsreader.txt"),
    text(`packaging/licenses/Bun-${Bun.version}.md`),
    runtimeNotices(),
    ...dependencies.map((name) => {
      const dir = join("node_modules", name)
      const manifest = text(join(dir, "package.json"))
      store(name, manifest)
      return `${name} ${JSON.parse(manifest).version}\n${text(join(dir, "LICENSE"))}`
    })
  ].join("\n\n")
}

const linkTarget = /^(<?)([^\s)>]+)(>?)((?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*)$/

// Archives carry README.md without the repository around it, so relative links are
// rewritten to the packaged commit. Absolute URLs and anchors are kept.
export function packagedReadme(markdown: string, commit: string, repo: string) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw Error("Packaged README links need a full commit")
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error("Unexpected repository " + repo)
  const absolute = (target: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) return target
    const [, path = "", suffix = ""] = /^([^?#]*)(.*)$/.exec(target) ?? []
    const full = posix.normalize(path)
    if (full === ".." || full.startsWith("../")) throw Error("README link leaves the repository: " + target)
    const kind = path.endsWith("/") || path === "" ? "tree" : "blob"
    const tail = full === "." ? "" : "/" + full.replace(/\/$/, "")
    return `https://github.com/${repo}/${kind}/${commit}${tail}${suffix}`
  }
  const rewrite = (inside: string) => {
    const match = linkTarget.exec(inside)
    return match ? match[1] + absolute(match[2]!) + match[3] + match[4] : inside
  }
  let fenced = false
  return markdown
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced
        return line
      }
      if (fenced) return line
      const reference = /^(\s{0,3}\[[^\]]+\]:\s*)(.*)$/.exec(line)
      if (reference) return reference[1] + rewrite(reference[2]!)
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, i) =>
          i % 2
            ? part
            : part
                .replace(/(\]\()([^()]*(?:\([^()]*\)[^()]*)*)(\))/g, (_, a, b, c) => a + rewrite(b) + c)
                .replace(/(\s(?:src|srcset)=")([^"]+)(")/g, (_, a, b, c) => a + absolute(b) + c)
        )
        .join("")
    })
    .join("\n")
}

export async function packageBuilds(flags: string[], commit: string, run: (cmd: string[]) => string) {
  if (pkg.packageManager !== "bun@" + Bun.version) throw Error("Use the pinned Bun version " + pkg.packageManager)
  const hostOnly = process.argv.includes("--host-only")
  const windowsOnly = process.argv.includes("--windows-only")
  if (windowsOnly && (hostOnly || process.argv.includes("--sign")))
    throw Error("--windows-only cannot be combined with --host-only or macOS signing")
  const host = `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch}`
  if (hostOnly && !Object.hasOwn(targets, host)) throw Error("Unsupported packaging host " + host)
  const signing = process.argv.includes("--sign")
  const notarize = process.argv.includes("--notarize")
  if (signing && process.platform !== "darwin") throw Error("Signing requires macOS")
  const identity = process.env["LOCALBASE_SIGN_IDENTITY"]
  const profile = process.env["LOCALBASE_NOTARY_PROFILE"]
  if (signing && (!identity || !/^[a-f0-9]{40}$/i.test(identity)))
    throw Error("Set LOCALBASE_SIGN_IDENTITY to the exact Developer ID certificate fingerprint")
  if (notarize && (!signing || !profile)) throw Error("--notarize requires --sign and LOCALBASE_NOTARY_PROFILE")
  mkdirSync("dist", { recursive: true })
  const work = mkdtempSync(resolve("dist", "matrix-"))
  const out = join(work, "archives")
  mkdirSync(out)
  const stage = join(work, "stage")
  mkdirSync(stage)
  const documents = ["LICENSE", "README.md", "THIRD_PARTY_NOTICES.txt"]
  copyFileSync("LICENSE", join(stage, "LICENSE"))
  const repo = process.env["GITHUB_REPOSITORY"] || "timsexperiments/LocalBase"
  writeFileSync(join(stage, "README.md"), packagedReadme(readFileSync("README.md", "utf8"), commit, repo))
  writeFileSync(join(stage, "THIRD_PARTY_NOTICES.txt"), notices(join(work, "metadata")))
  const archives: string[] = []
  for (const [name, target] of Object.entries(targets)) {
    if (hostOnly && name !== host) continue
    const windows = name === "windows-x64"
    if (windowsOnly && !windows) continue
    const mac = name.startsWith("macos")
    const binary = "local-base-" + name
    const path = join(stage, windows ? "local-base.exe" : binary)
    const archive = join(out, binary + (mac || windows ? ".zip" : ".tar.gz"))
    console.log("Building", name)
    run([...flags, "--target=" + target, "--outfile", path])
    if (mac && signing && identity) {
      run([
        "codesign",
        "--force",
        "--timestamp",
        "--options",
        "runtime",
        "--identifier",
        "com.timsexperiments.localbase",
        "--entitlements",
        "scripts/entitlements.plist",
        "--sign",
        identity,
        path
      ])
      run(["codesign", "--verify", "--strict", path])
    }
    if (name === host) {
      const { data } = JSON.parse(run([path, "--json", "--version"]))
      if (
        data.commit !== commit ||
        data.version !== Version ||
        data.runtime !== "bun" + Bun.version ||
        data.date === "unknown"
      )
        throw Error("Wrong packaged revision")
    }
    if (mac || windows) {
      run(["zip", "-qjX", archive, path, ...documents.map((file) => join(stage, file))])
      if (mac && notarize && profile) {
        const receipt = JSON.parse(
          run([
            "xcrun",
            "notarytool",
            "submit",
            archive,
            "--keychain-profile",
            profile,
            "--wait",
            "--output-format",
            "json"
          ])
        )
        if (receipt.status !== "Accepted") throw Error(`Notarization failed for ${name}: ${receipt.id}`)
        writeFileSync(join(work, name + "-notarization.json"), JSON.stringify(receipt, null, 2))
      }
    } else
      run([
        "tar",
        ...(process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : []),
        "-czf",
        archive,
        "-C",
        stage,
        binary,
        ...documents
      ])
    archives.push(archive)
  }
  const source = join(out, "local-base-source.tar.gz")
  run(["git", "archive", "--format=tar.gz", "--prefix=LocalBase/", "-o", source, commit])
  archives.push(source)
  const sums = []
  for (const archive of archives) {
    const hash = createHash("sha256")
    for await (const chunk of Bun.file(archive).stream()) hash.update(chunk)
    sums.push(hash.digest("hex") + "  " + archive.slice(out.length + 1))
  }
  writeFileSync(join(out, "checksums.txt"), sums.join("\n") + "\n")
  const final = join(work, notarize ? "notarized" : signing ? "signed" : "unsigned")
  renameSync(out, final)
  console.log(final)
}
