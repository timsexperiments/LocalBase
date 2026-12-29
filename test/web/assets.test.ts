// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join, normalize } from "node:path"
import { gunzipSync } from "node:zlib"
import { STATIC_FILES, TEMPLATE_FILES, staticFile, versionOf } from "../../src/web/assets.ts"
import { CSP } from "../../src/web/core.ts"
import { words } from "../../src/web/funcs.ts"
import { REPO } from "../fixture.ts"
import { tempDir } from "../runtime/llmtest.ts"
import { computer, openApp } from "./harness.ts"

const WEB = join(REPO, "assets/web")
const STATIC = join(WEB, "static")

const filesUnder = (dir: string): Array<string> =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== ".DS_Store")
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort()

describe("embedded files", () => {
  test("name every static file and template there is", () => {
    expect(STATIC_FILES.map(([name]) => name).sort()).toEqual(filesUnder(STATIC))
    expect(Object.keys(TEMPLATE_FILES).sort()).toEqual(filesUnder(join(WEB, "templates")))
  })

  test("have no form that htmx posts and that could go into the page's address before it does", () => {
    const forms = filesUnder(join(WEB, "templates")).flatMap((name) =>
      [...fs.readFileSync(join(WEB, "templates", name), "utf8").matchAll(/<form\b(?:[^>"]|"[^"]*")*>/g)].map(
        ([tag]) => tag
      )
    )
    const posted = forms.filter((tag) => tag.includes("hx-post="))
    expect(posted.length).toBeGreaterThan(0)
    expect(posted.filter((tag) => !tag.includes('method="post"'))).toEqual([])
    // htmx takes over new forms once an answer has settled: with a delay, a quick click would come first.
    expect(fs.readFileSync(join(WEB, "templates/layout.html"), "utf8")).toContain('"defaultSettleDelay":0')
  })

  test("hold the vendored bytes their pins name", () => {
    const pins = fs
      .readFileSync(join(STATIC, "vendor/PINS"), "utf8")
      .split("\n")
      .map(words)
      .filter((line) => line.length >= 2 && !line[0]!.startsWith("#"))
    expect(pins.length).toBeGreaterThan(0)
    for (const [name, digest] of pins) {
      const bytes = staticFile(`vendor/${name}`) ?? new Uint8Array()
      expect([name, createHash("sha256").update(bytes).digest("hex")]).toEqual([name, digest!])
    }
  })

  test("are the same in a compiled binary", () => {
    const script = join(import.meta.dir, "embedcheck.ts")
    const binary = join(tempDir(), "embedcheck")
    expect(Bun.spawnSync(["bun", "build", "--compile", script, "--outfile", binary]).exitCode).toBe(0)
    const compiled = Bun.spawnSync([binary], { cwd: dirname(binary) }).stdout.toString()
    expect(compiled).toBe(Bun.spawnSync(["bun", script]).stdout.toString())
    expect(JSON.parse(compiled)).toMatchObject({ files: STATIC_FILES.length })
  }, 60_000)
})

describe("serving assets", () => {
  const app = openApp()

  test("a versioned address is kept forever, any other is checked again", async () => {
    const css = await app.get(`/app/assets/app.css?v=${versionOf("app.css")}`)
    expect(css.headers.get("Content-Type")).toBe("text/css; charset=utf-8")
    expect(css.headers.get("Cache-Control")).toContain("immutable")
    const unversioned = await app.get("/app/assets/js/markdown.js")
    expect([unversioned.status, unversioned.headers.get("Cache-Control")]).toEqual([200, "no-cache"])
    expect((await app.get("/app/assets/nope.js")).status).toBe(404)
  })

  test("the scripts a script imports carry its version, and an older version is never kept", async () => {
    const page = await app.get("/app/chat")
    const src = /src="([^"]+\/js\/chat\.js)"/.exec(page.body)![1]!
    const cache = async (url: string) => {
      const { status, headers } = await app.get(url)
      return [status, headers.get("Cache-Control")]
    }
    const imported = new URL("./chat-core.js", `http://localhost${src}`).pathname
    expect(await cache(imported)).toEqual([200, "public, max-age=31536000, immutable"])
    expect(await cache(imported.replace(/[0-9a-f]{12}/, "000000000000"))).toEqual([200, "no-store"])
  })

  test("what a script imports from the vendored files carries its version too, and what reads documents reaches nothing", async () => {
    const { body } = await app.get("/app/chat")
    const src = /src="([^"]+\/js\/chat\.js)"/.exec(body)![1]!
    const headers = async (name: string) => {
      const answer = await app.get(new URL(`../${name}`, `http://localhost${src}`).pathname)
      return ["Content-Type", "Cache-Control", "Content-Security-Policy"].map((header) => answer.headers.get(header))
    }
    const kept = ["text/javascript; charset=utf-8", "public, max-age=31536000, immutable"]
    expect(await headers("vendor/pdfjs-6.5.438.min.mjs")).toEqual([...kept, CSP])
    for (const worker of ["pdf", "office"])
      expect(await headers(`js/document-${worker}-worker.js`)).toEqual([
        ...kept,
        "default-src 'none'; script-src 'self'"
      ])
  })

  test("a tab left open over an update loads the whole page when it follows a link", async () => {
    const { body } = await app.get("/app/voices")
    const [, version] = /"X-Localbase-Scripts": "([^"]+)"/.exec(body)!
    const follow = (scripts?: string) =>
      app.get("/app/studio/speech?from=a", {
        "HX-Request": "true",
        "HX-Boosted": "true",
        "X-Localbase-Scripts": scripts
      })
    expect((await follow(version)).body).toContain("<!doctype html>")
    for (const old of [undefined, "000000000000"]) {
      const { status, headers, body } = await follow(old)
      expect([status, headers.get("HX-Redirect"), body]).toEqual([204, "/app/studio/speech?from=a", ""])
    }
  })

  test("text is compressed for a browser that asks", async () => {
    const plain = await app.get("/app/assets/app.css")
    const zipped = await app.get("/app/assets/app.css", { "Accept-Encoding": "br, gzip" })
    expect([plain.headers.get("Content-Encoding"), zipped.headers.get("Content-Encoding")]).toEqual([null, "gzip"])
    expect([plain.headers.get("Vary"), zipped.headers.get("Vary")]).toEqual(["Accept-Encoding", "Accept-Encoding"])
    expect(gunzipSync(zipped.raw).toString()).toBe(plain.body)
  })
})

describe("page size", () => {
  const PAGE_HTML = 8 << 10
  const PAGE_ASSETS = 62 << 10
  const CHAT_ASSETS = (86 << 10) + 512
  const FONTS = 82 << 10
  const COMPRESSOR_ALLOWANCE = 1.01

  const gzipped = (content: string) => Bun.gzipSync(content, { level: 9 }).length

  /** A page's stylesheet and scripts, and what those scripts import. */
  const assetsOf = (html: string): Set<string> => {
    const seen = new Set<string>()
    const imports = /^\s*(?:import|export)[^;"']*from\s+["'](\.\/[^"']+)["']|^\s*import\s+["'](\.\/[^"']+)["']/gm
    const follow = (name: string) => {
      if (seen.has(name)) return
      seen.add(name)
      if (!name.endsWith(".js")) return
      for (const m of fs.readFileSync(join(STATIC, name), "utf8").matchAll(imports))
        follow(normalize(join(dirname(name), m[1] ?? m[2]!)))
    }
    for (const m of html.matchAll(/\/app\/assets\/(?:[0-9a-f]{12}\/)?([^"?]+\.(?:css|js))/g)) follow(m[1]!)
    return seen
  }

  test.each([
    ["/app/studio", PAGE_ASSETS],
    ["/app/studio/image", PAGE_ASSETS],
    ["/app/studio/video", PAGE_ASSETS],
    ["/app/studio/speech", PAGE_ASSETS],
    ["/app/studio/transcribe", PAGE_ASSETS],
    ["/app/studio/decisions", PAGE_ASSETS],
    ["/app/studio/search", PAGE_ASSETS],
    ["/app/chat", CHAT_ASSETS]
  ])("%s stays within its budget", async (path, budget) => {
    const selected = { llm: ["qwen3.5-4b-q4_k_m", "clef-flash-q4_k_m"], image: ["dreamshaper-8-lcm"] }
    const { body } = await openApp(await computer({ selected })).get(path)
    const assets = [...assetsOf(body)].reduce((n, name) => n + gzipped(fs.readFileSync(join(STATIC, name), "utf8")), 0)
    expect(gzipped(body)).toBeLessThanOrEqual(PAGE_HTML * COMPRESSOR_ALLOWANCE)
    expect(assets).toBeLessThanOrEqual(budget * COMPRESSOR_ALLOWANCE)
  })

  test("the fonts stay within theirs", () => {
    const fonts = filesUnder(STATIC).filter((name) => name.endsWith(".woff2"))
    expect(fonts.reduce((n, name) => n + fs.statSync(join(STATIC, name)).size, 0)).toBeLessThanOrEqual(FONTS)
  })
})
