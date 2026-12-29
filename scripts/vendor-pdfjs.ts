// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Copies the parts of pdf.js that reading text needs into assets/web/static/vendor, from the pinned npm
 * archive. With --check it changes nothing, and fails unless the files there came from that archive.
 *
 * The legacy build carries what older browsers lack: the other one needs a browser from 2026. The
 * character maps, which PDFs in Chinese, Japanese and Korean may need, become one file: gzip of a line
 * of JSON, {name: [offset, length]}, followed by the maps.
 *
 * What unpacks scans (JBIG2 and fax, JPEG 2000) is a folder of its own, because pdf.js knows its files by
 * their names. They are the ones without WebAssembly, which the page's policy doesn't allow.
 *
 * The parser is changed where it makes data out of the file, so that a small file can't have it make
 * gigabytes unasked, and where reading text passes over pictures and text that isn't drawn: CHANGES has
 * each place. What they call is in assets/web/static/js/document-pdf-worker.js.
 *
 * For another version, change VERSION and SHA256, run it, put the digests it prints in vendor/PINS, and
 * rename the files in src/web/assets.ts and assets/web/static/js/document-pdf*.js.
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { gunzipSync, gzipSync } from "node:zlib"

const VERSION = "6.5.438"
const SHA256 = "7461aefcd27c4ef0dd76f9ca5760f09466eb6b3f934432670c12132e7b3d6faa"
const VENDOR = resolve(import.meta.dir, "../assets/web/static/vendor")

const NOTICE = `/*
 * Changed by LocalBase: unpacking streams, storing character maps and putting text together are counted
 * first, a page's annotations are read by LocalBase, and pictures and undrawn text are told of. See CHANGES in scripts/vendor-pdfjs.ts.
 */
`
/** What is in the parser, and what takes its place. */
const CHANGES = [
  // Every filter for data but Brotli's unpacks into this buffer. Brotli's makes pieces of this size.
  [
    "const a=new Uint8Array(n);a.set(t);return this.buffer=a}",
    "globalThis.unpack(n,t.byteLength);const a=new Uint8Array(n);a.set(t);return this.buffer=a}"
  ],
  ["let e=new Int8Array(16384);r.push(e);", "globalThis.unpack(a+16384,a);let e=new Int8Array(16384);r.push(e);"],
  // Every character map is filled here, and each font has its own.
  ["set(e,t){this.#V=null;", "set(e,t){globalThis.keep(32+2*(t?.length??0));this.#V=null;"],
  ["u||m.str.push(d)", "u||m.str.push(globalThis.weighText(d,_.undrawn))"],
  // Reading text passes over the way it is drawn (operator 38), pictures inside the page's own steps (65)
  // and other pictures.
  [
    "case Fr:flushTextContentItem();",
    "case 38:_.undrawn=3===y[0]||7===y[0];break;case 65:globalThis.sawPicture(()=>y[0],a.state.ctm);break;case Fr:flushTextContentItem();"
  ],
  [
    "if(k&&x.getByName(j))break;next(",
    "globalThis.sawPicture(()=>A.get(j),a.state.ctm);if(k&&x.getByName(j))break;next("
  ],
  [
    `util_shadow(this,"annotations",Array.isArray(e)?e:[])`,
    `util_shadow(this,"annotations",globalThis.readAnnotations(e,this.xref,stringToPDFString))`
  ]
] as const

const { values } = parseArgs({ options: { check: { type: "boolean", default: false } } })
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const url = `https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-${VERSION}.tgz`
const answer = await fetch(url)
if (!answer.ok) throw new Error(`${url}: ${answer.status}`)
const archive = new Uint8Array(await answer.arrayBuffer())
if (sha256(archive) !== SHA256) throw new Error(`${url} has checksum ${sha256(archive)}, not the pinned one`)

const dir = mkdtempSync(join(tmpdir(), "localbase-pdfjs-"))
try {
  writeFileSync(join(dir, "pdfjs.tgz"), archive)
  const unpacked = Bun.spawnSync(["tar", "-xzf", "pdfjs.tgz"], { cwd: dir, stderr: "inherit" })
  if (unpacked.exitCode !== 0) throw new Error("the archive could not be unpacked")
  const file = (path: string) => readFileSync(join(dir, "package", path))

  let parser = file("legacy/build/pdf.worker.min.mjs").toString("utf8")
  for (const [theirs, ours] of CHANGES) {
    if (parser.split(theirs).length !== 2) throw new Error(`the parser doesn't have ${theirs} once`)
    parser = parser.replace(theirs, () => ours)
  }
  const changed = Buffer.from(NOTICE + parser)

  const maps = readdirSync(join(dir, "package/cmaps"))
    .filter((name) => name.endsWith(".bcmap"))
    .sort()
    .map((name) => ({ name, bytes: file(`cmaps/${name}`) }))
  let offset = 0
  const index = Object.fromEntries(
    maps.map(({ name, bytes }) => [name, [(offset += bytes.length) - bytes.length, bytes.length]])
  )
  const pack = Buffer.concat([Buffer.from(JSON.stringify(index) + "\n"), ...maps.map(({ bytes }) => bytes)])

  const scanLicenses = Buffer.concat(
    ["JBIG2", "PDFJS_JBIG2", "OPENJPEG", "PDFJS_OPENJPEG"].flatMap((name) => [
      Buffer.from(`${name}\n\n`),
      file(`wasm/LICENSE_${name}`),
      Buffer.from("\n\n")
    ])
  )
  mkdirSync(join(VENDOR, `pdfjs-${VERSION}`), { recursive: true })

  const files: ReadonlyArray<readonly [name: string, bytes: Uint8Array, stored: Uint8Array]> = [
    ...(
      [
        [`pdfjs-${VERSION}.min.mjs`, "legacy/build/pdf.min.mjs"],
        ["pdfjs-LICENSE", "LICENSE"],
        ["pdfjs-cmaps-LICENSE", "cmaps/LICENSE"],
        [`pdfjs-${VERSION}/jbig2_nowasm_fallback.js`, "wasm/jbig2_nowasm_fallback.js"],
        [`pdfjs-${VERSION}/openjpeg_nowasm_fallback.js`, "wasm/openjpeg_nowasm_fallback.js"]
      ] as const
    ).map(([name, from]) => [name, file(from), file(from)] as const),
    ["pdfjs-scans-LICENSE", scanLicenses, scanLicenses],
    [`pdfjs-worker-${VERSION}.min.mjs`, changed, changed],
    [`pdfjs-cmaps-${VERSION}.gz`, pack, gzipSync(pack, { level: 9 })]
  ]
  for (const [name, bytes, stored] of files) {
    const path = join(VENDOR, name)
    if (!values.check) writeFileSync(path, stored)
    const there = readFileSync(path)
    // Two versions of zlib can compress the same bytes differently.
    const same = Buffer.from(bytes).equals(name.endsWith(".gz") ? gunzipSync(there) : there)
    if (!same) throw new Error(`${name} is not what pdfjs-dist ${VERSION} holds`)
    console.log(`${name} ${sha256(there)} (${there.length} bytes)`)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
