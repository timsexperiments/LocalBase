// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The files the pages need, imported `with { type: "file" }` or `"text"` so that `bun build --compile`
 * embeds them, and how static files are served.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { notFound, type Req, type Res } from "./http.ts"
import s0 from "../../assets/web/static/app.css" with { type: "file" }
import s1 from "../../assets/web/static/brand/app-icon-180.png" with { type: "file" }
import s2 from "../../assets/web/static/brand/app-icon-192.png" with { type: "file" }
import s3 from "../../assets/web/static/brand/app-icon-512.png" with { type: "file" }
import s4 from "../../assets/web/static/brand/app-icon.svg" with { type: "file" }
import s5 from "../../assets/web/static/brand/favicon.svg" with { type: "file" }
import s6 from "../../assets/web/static/brand/manifest.webmanifest" with { type: "file" }
import s7 from "../../assets/web/static/brand/mark-dark.svg" with { type: "file" }
import s8 from "../../assets/web/static/brand/mark-light.svg" with { type: "file" }
import s9 from "../../assets/web/static/brand/mark-mono.svg" with { type: "file" }
import s10 from "../../assets/web/static/fonts/LICENSE-figtree.txt" with { type: "file" }
import s11 from "../../assets/web/static/fonts/LICENSE-newsreader.txt" with { type: "file" }
import s12 from "../../assets/web/static/fonts/figtree-latin-wght-v1.woff2" with { type: "file" }
import s13 from "../../assets/web/static/fonts/newsreader-latin-wght-v1.woff2" with { type: "file" }
import s14 from "../../assets/web/static/js/admin.js" with { type: "file" }
import s15 from "../../assets/web/static/js/attachments.js" with { type: "file" }
import s16 from "../../assets/web/static/js/audio.js" with { type: "file" }
import s17 from "../../assets/web/static/js/chat-core.js" with { type: "file" }
import s18 from "../../assets/web/static/js/chat.js" with { type: "file" }
import s19 from "../../assets/web/static/js/connect.js" with { type: "file" }
import s20 from "../../assets/web/static/js/decision-read.js" with { type: "file" }
import s21 from "../../assets/web/static/js/decisions.js" with { type: "file" }
import s22 from "../../assets/web/static/js/dictation.js" with { type: "file" }
import s_dictation_context from "../../assets/web/static/js/dictation-context.js" with { type: "file" }
import s23 from "../../assets/web/static/js/discover.js" with { type: "file" }
import s24 from "../../assets/web/static/js/generation.js" with { type: "file" }
import s25 from "../../assets/web/static/js/icon-names.js" with { type: "file" }
import s26 from "../../assets/web/static/js/image.js" with { type: "file" }
import s27 from "../../assets/web/static/js/lab-prompt.js" with { type: "file" }
import s28 from "../../assets/web/static/js/lab.js" with { type: "file" }
import s29 from "../../assets/web/static/js/markdown.js" with { type: "file" }
import s30 from "../../assets/web/static/js/person.js" with { type: "file" }
import s31 from "../../assets/web/static/js/requests.js" with { type: "file" }
import s32 from "../../assets/web/static/js/runs.js" with { type: "file" }
import s33 from "../../assets/web/static/js/search-core.js" with { type: "file" }
import s34 from "../../assets/web/static/js/search.js" with { type: "file" }
import s35 from "../../assets/web/static/js/session.js" with { type: "file" }
import s36 from "../../assets/web/static/js/settings.js" with { type: "file" }
import s37 from "../../assets/web/static/js/shell.js" with { type: "file" }
import s38 from "../../assets/web/static/js/speech.js" with { type: "file" }
import s39 from "../../assets/web/static/js/tools.js" with { type: "file" }
import s40 from "../../assets/web/static/js/transcribe.js" with { type: "file" }
import s41 from "../../assets/web/static/js/video.js" with { type: "file" }
import s42 from "../../assets/web/static/js/voices.js" with { type: "file" }
import s43 from "../../assets/web/static/vendor/PINS" with { type: "file" }
import s44 from "../../assets/web/static/vendor/htmx-2.0.10.min.js" with { type: "file" }
import s45 from "../../assets/web/static/vendor/htmx-LICENSE" with { type: "file" }
import s_chat_store from "../../assets/web/static/js/chat-store.js" with { type: "file" }
import s_chat_dictation from "../../assets/web/static/js/chat-dictation.js" with { type: "file" }
import s_chat_settings from "../../assets/web/static/js/chat-settings.js" with { type: "file" }
import s_chat_menu from "../../assets/web/static/js/chat-menu.js" with { type: "file" }
import s_own from "../../assets/web/static/js/chat-own.js" with { type: "file" }
import s_ownView from "../../assets/web/static/js/chat-own-view.js" with { type: "file" }
import s_chat_web from "../../assets/web/static/js/chat-web.js" with { type: "file" }
import s_chat_steps from "../../assets/web/static/js/chat-steps.js" with { type: "file" }
import s_chat_markup from "../../assets/web/static/js/chat-markup.js" with { type: "file" }
import s_chat_reply from "../../assets/web/static/js/chat-reply.js" with { type: "file" }
import s_chat_web_view from "../../assets/web/static/js/chat-web-view.js" with { type: "file" }
import s_chat_picker from "../../assets/web/static/js/chat-picker.js" with { type: "file" }
import s_chat_saving from "../../assets/web/static/js/chat-saving.js" with { type: "file" }
import s_chat_research from "../../assets/web/static/js/chat-research.js" with { type: "file" }
import s_chat_replay from "../../assets/web/static/js/chat-replay.js" with { type: "file" }
import s_chat_stream from "../../assets/web/static/js/chat-stream.js" with { type: "file" }
import s_chat_request from "../../assets/web/static/js/chat-request.js" with { type: "file" }
import s_chat_run from "../../assets/web/static/js/chat-run.js" with { type: "file" }
import s_chat_compact from "../../assets/web/static/js/chat-compact.js" with { type: "file" }
import s_chat_media from "../../assets/web/static/js/chat-media.js" with { type: "file" }
import s_chat_backup from "../../assets/web/static/js/chat-backup.js" with { type: "file" }
import s_finder from "../../assets/web/static/js/finder.js" with { type: "file" }
import s_refused from "../../assets/web/static/js/refused.js" with { type: "file" }
import s_chat_files from "../../assets/web/static/js/chat-files.js" with { type: "file" }
import s_documents from "../../assets/web/static/js/documents.js" with { type: "file" }
import s_document_worker from "../../assets/web/static/js/document-worker.js" with { type: "file" }
import s_document_office from "../../assets/web/static/js/document-office.js" with { type: "file" }
import s_document_office_worker from "../../assets/web/static/js/document-office-worker.js" with { type: "file" }
import s_office from "../../assets/web/static/js/office.js" with { type: "file" }
import s_office_zip from "../../assets/web/static/js/office-zip.js" with { type: "file" }
import s_office_marks from "../../assets/web/static/js/office-marks.js" with { type: "file" }
import s_office_xml from "../../assets/web/static/js/office-xml.js" with { type: "file" }
import s_office_word from "../../assets/web/static/js/office-word.js" with { type: "file" }
import s_office_excel from "../../assets/web/static/js/office-excel.js" with { type: "file" }
import s_office_powerpoint from "../../assets/web/static/js/office-powerpoint.js" with { type: "file" }
import s_document_pdf from "../../assets/web/static/js/document-pdf.js" with { type: "file" }
import s_document_pdf_worker from "../../assets/web/static/js/document-pdf-worker.js" with { type: "file" }
import s_promise_with_resolvers from "../../assets/web/static/js/promise-with-resolvers.js" with { type: "file" }
import s_document_password from "../../assets/web/static/js/document-password.js" with { type: "file" }
import s_pdfjs from "../../assets/web/static/vendor/pdfjs-6.5.438.min.mjs" with { type: "file" }
import s_pdfjs_worker from "../../assets/web/static/vendor/pdfjs-worker-6.5.438.min.mjs" with { type: "file" }
import s_pdfjs_cmaps from "../../assets/web/static/vendor/pdfjs-cmaps-6.5.438.gz" with { type: "file" }
import s_pdfjs_jbig2 from "../../assets/web/static/vendor/pdfjs-6.5.438/jbig2_nowasm_fallback.js" with { type: "file" }
import s_pdfjs_openjpeg from "../../assets/web/static/vendor/pdfjs-6.5.438/openjpeg_nowasm_fallback.js" with { type: "file" }
import s_pdfjs_scans_license from "../../assets/web/static/vendor/pdfjs-scans-LICENSE" with { type: "file" }
import s_read_recording from "../../assets/web/static/js/read-recording.js" with { type: "file" }
import s_read_picture from "../../assets/web/static/js/read-picture.js" with { type: "file" }
import s_pdfjs_license from "../../assets/web/static/vendor/pdfjs-LICENSE" with { type: "file" }
import s_pdfjs_cmaps_license from "../../assets/web/static/vendor/pdfjs-cmaps-LICENSE" with { type: "file" }
import s_chat_refusal from "../../assets/web/static/js/chat-refusal.js" with { type: "file" }
import s_chat_tools from "../../assets/web/static/js/chat-tools.js" with { type: "file" }
import s46 from "../../assets/web/static/js/picture.js" with { type: "file" }
import s47 from "../../assets/web/static/js/record.js" with { type: "file" }
import s_chat_continue from "../../assets/web/static/js/chat-continue.js" with { type: "file" }
import s_chat_context from "../../assets/web/static/js/chat-context.js" with { type: "file" }
import t_admin from "../../assets/web/templates/admin.html" with { type: "text" }
import t_backends from "../../assets/web/templates/backends.html" with { type: "text" }
import t_chat from "../../assets/web/templates/chat.html" with { type: "text" }
import t_connect from "../../assets/web/templates/connect.html" with { type: "text" }
import t_details from "../../assets/web/templates/details.html" with { type: "text" }
import t_forbidden from "../../assets/web/templates/forbidden.html" with { type: "text" }
import t_get from "../../assets/web/templates/get.html" with { type: "text" }
import t_import from "../../assets/web/templates/import.html" with { type: "text" }
import t_lab from "../../assets/web/templates/lab.html" with { type: "text" }
import t_layout from "../../assets/web/templates/layout.html" with { type: "text" }
import t_library from "../../assets/web/templates/library.html" with { type: "text" }
import t_localsignin from "../../assets/web/templates/localsignin.html" with { type: "text" }
import t_noaccess from "../../assets/web/templates/noaccess.html" with { type: "text" }
import t_notfound from "../../assets/web/templates/notfound.html" with { type: "text" }
import t_parts from "../../assets/web/templates/parts.html" with { type: "text" }
import t_running from "../../assets/web/templates/running.html" with { type: "text" }
import t_settings from "../../assets/web/templates/settings.html" with { type: "text" }
import t_studio from "../../assets/web/templates/studio.html" with { type: "text" }
import t_usage from "../../assets/web/templates/usage.html" with { type: "text" }
import t_tools from "../../assets/web/templates/tools.html" with { type: "text" }
import t_voices from "../../assets/web/templates/voices.html" with { type: "text" }
import t_welcome from "../../assets/web/templates/welcome.html" with { type: "text" }
import themeText from "../../assets/web/css/theme.css" with { type: "text" }

/** Each static file by its name under static/, and where Bun reads it. */
export const STATIC_FILES: ReadonlyArray<readonly [string, string]> = [
  ["app.css", s0],
  ["brand/app-icon-180.png", s1],
  ["brand/app-icon-192.png", s2],
  ["brand/app-icon-512.png", s3],
  ["brand/app-icon.svg", s4],
  ["brand/favicon.svg", s5],
  ["brand/manifest.webmanifest", s6],
  ["brand/mark-dark.svg", s7],
  ["brand/mark-light.svg", s8],
  ["brand/mark-mono.svg", s9],
  ["fonts/LICENSE-figtree.txt", s10],
  ["fonts/LICENSE-newsreader.txt", s11],
  ["fonts/figtree-latin-wght-v1.woff2", s12],
  ["fonts/newsreader-latin-wght-v1.woff2", s13],
  ["js/admin.js", s14],
  ["js/attachments.js", s15],
  ["js/audio.js", s16],
  ["js/chat-core.js", s17],
  ["js/chat.js", s18],
  ["js/connect.js", s19],
  ["js/decision-read.js", s20],
  ["js/decisions.js", s21],
  ["js/dictation.js", s22],
  ["js/dictation-context.js", s_dictation_context],
  ["js/discover.js", s23],
  ["js/generation.js", s24],
  ["js/icon-names.js", s25],
  ["js/image.js", s26],
  ["js/lab-prompt.js", s27],
  ["js/lab.js", s28],
  ["js/markdown.js", s29],
  ["js/person.js", s30],
  ["js/picture.js", s46],
  ["js/record.js", s47],
  ["js/requests.js", s31],
  ["js/runs.js", s32],
  ["js/search-core.js", s33],
  ["js/search.js", s34],
  ["js/session.js", s35],
  ["js/settings.js", s36],
  ["js/shell.js", s37],
  ["js/speech.js", s38],
  ["js/tools.js", s39],
  ["js/transcribe.js", s40],
  ["js/video.js", s41],
  ["js/voices.js", s42],
  ["js/chat-store.js", s_chat_store],
  ["js/chat-dictation.js", s_chat_dictation],
  ["js/chat-settings.js", s_chat_settings],
  ["js/chat-menu.js", s_chat_menu],
  ["js/chat-own.js", s_own],
  ["js/chat-own-view.js", s_ownView],
  ["js/chat-web.js", s_chat_web],
  ["js/chat-steps.js", s_chat_steps],
  ["js/chat-markup.js", s_chat_markup],
  ["js/chat-reply.js", s_chat_reply],
  ["js/chat-web-view.js", s_chat_web_view],
  ["js/chat-picker.js", s_chat_picker],
  ["js/chat-saving.js", s_chat_saving],
  ["js/chat-compact.js", s_chat_compact],
  ["js/chat-stream.js", s_chat_stream],
  ["js/chat-research.js", s_chat_research],
  ["js/chat-replay.js", s_chat_replay],
  ["js/chat-request.js", s_chat_request],
  ["js/chat-run.js", s_chat_run],
  ["js/chat-media.js", s_chat_media],
  ["js/chat-backup.js", s_chat_backup],
  ["js/finder.js", s_finder],
  ["js/refused.js", s_refused],
  ["js/chat-files.js", s_chat_files],
  ["js/documents.js", s_documents],
  ["js/document-worker.js", s_document_worker],
  ["js/document-office.js", s_document_office],
  ["js/document-office-worker.js", s_document_office_worker],
  ["js/office.js", s_office],
  ["js/office-zip.js", s_office_zip],
  ["js/office-marks.js", s_office_marks],
  ["js/office-xml.js", s_office_xml],
  ["js/office-word.js", s_office_word],
  ["js/office-excel.js", s_office_excel],
  ["js/office-powerpoint.js", s_office_powerpoint],
  ["js/document-pdf.js", s_document_pdf],
  ["js/read-picture.js", s_read_picture],
  ["js/read-recording.js", s_read_recording],
  ["js/document-pdf-worker.js", s_document_pdf_worker],
  ["js/promise-with-resolvers.js", s_promise_with_resolvers],
  ["js/document-password.js", s_document_password],
  ["js/chat-refusal.js", s_chat_refusal],
  ["js/chat-tools.js", s_chat_tools],
  ["js/chat-context.js", s_chat_context],
  ["js/chat-continue.js", s_chat_continue],
  ["vendor/PINS", s43],
  ["vendor/htmx-2.0.10.min.js", s44],
  ["vendor/htmx-LICENSE", s45],
  ["vendor/pdfjs-6.5.438.min.mjs", s_pdfjs],
  ["vendor/pdfjs-worker-6.5.438.min.mjs", s_pdfjs_worker],
  ["vendor/pdfjs-cmaps-6.5.438.gz", s_pdfjs_cmaps],
  ["vendor/pdfjs-6.5.438/jbig2_nowasm_fallback.js", s_pdfjs_jbig2],
  ["vendor/pdfjs-6.5.438/openjpeg_nowasm_fallback.js", s_pdfjs_openjpeg],
  ["vendor/pdfjs-scans-LICENSE", s_pdfjs_scans_license],
  ["vendor/pdfjs-LICENSE", s_pdfjs_license],
  ["vendor/pdfjs-cmaps-LICENSE", s_pdfjs_cmaps_license]
]

// bun-types types an HTML import as a bundle; with `type: text` it is the text.
const text = (t: unknown): string => (typeof t === "string" ? t : String(t))

/** Each template file by its name, and its text. */
export const TEMPLATE_FILES: Readonly<Record<string, string>> = {
  "admin.html": text(t_admin),
  "backends.html": text(t_backends),
  "chat.html": text(t_chat),
  "connect.html": text(t_connect),
  "details.html": text(t_details),
  "forbidden.html": text(t_forbidden),
  "get.html": text(t_get),
  "import.html": text(t_import),
  "lab.html": text(t_lab),
  "layout.html": text(t_layout),
  "library.html": text(t_library),
  "localsignin.html": text(t_localsignin),
  "noaccess.html": text(t_noaccess),
  "notfound.html": text(t_notfound),
  "parts.html": text(t_parts),
  "running.html": text(t_running),
  "settings.html": text(t_settings),
  "studio.html": text(t_studio),
  "usage.html": text(t_usage),
  "tools.html": text(t_tools),
  "voices.html": text(t_voices),
  "welcome.html": text(t_welcome)
}

/** css/theme.css, which the browser bar colors are read from. */
const THEME_CSS: string = themeText

const staticPaths = new Map(STATIC_FILES)
const staticBytes = new Map<string, Uint8Array>()
const versions = new Map<string, string>()
const gzipped = new Map<string, Uint8Array>()

const cached = <A>(cache: Map<string, A>, key: string, make: () => A): A => {
  const have = cache.get(key)
  if (have !== undefined) return have
  const made = make()
  cache.set(key, made)
  return made
}

/** A static file, read on first request: API-only processes need no scripts or fonts. */
export const staticFile = (name: string): Uint8Array | undefined => {
  const path = staticPaths.get(name)
  return path === undefined ? undefined : cached(staticBytes, name, () => readFileSync(path))
}

/** The start of a hash of a file's content ("" for none). */
export const versionOf = (name: string): string => {
  const bytes = staticFile(name)
  if (bytes === undefined) return ""
  return cached(versions, name, () => createHash("sha256").update(bytes).digest("hex").slice(0, 12))
}

/**
 * The version of all the scripts together. It is a folder in their address, so the scripts a script
 * imports by relative path carry it too. Otherwise a cache that keeps files longer than it is told, as
 * Cloudflare's does, mixes the scripts of two releases and the page's own never start. Vendored files
 * they import are found the same way, and have their own version in their name.
 */
export const scriptsVersion = (): string =>
  cached(versions, "js/", () => {
    const hash = createHash("sha256")
    for (const [name] of STATIC_FILES) if (name.startsWith("js/")) hash.update(name).update(versionOf(name))
    return hash.digest("hex").slice(0, 12)
  })

export const assetURL = (name: string): string =>
  name.startsWith("js/") ? `/app/assets/${scriptsVersion()}/${name}` : `/app/assets/${name}?v=${versionOf(name)}`

/** The link every page, the sign-in pages included, uses for the style sheet. */
export const stylesheetURL = (): string => assetURL("app.css")

/** The browser bar's color for a color scheme, read from the theme file. */
export const themeColor = (scheme: "light" | "dark"): string =>
  new RegExp(`theme-color ${scheme}: (#[0-9a-fA-F]{6})`).exec(THEME_CSS)?.[1] ?? ""

const TYPES: Readonly<Record<string, string>> = {
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  woff2: "font/woff2",
  webmanifest: "application/manifest+json"
}

/** Serves a static file by its exact name: immutable when asked for by version. */
export const serveAsset = (r: Req, w: Res): void => {
  const [, folder, name = ""] = /^(?:([0-9a-f]{12})\/(?=(?:js|vendor)\/))?(.*)$/.exec(r.pathValue("name")) ?? []
  const bytes = staticFile(name)
  if (bytes === undefined) return notFound(w)
  const type = TYPES[name.slice(name.lastIndexOf(".") + 1)] ?? "application/octet-stream"
  w.headers.set("Content-Type", type)
  // They parse files from anywhere. The page hands them all they need, so past their scripts they may reach nothing.
  if (/^js\/document-.*-worker\.js$/.test(name))
    w.headers.set("Content-Security-Policy", "default-src 'none'; script-src 'self'")
  const immutable = folder === scriptsVersion() || r.queryGet("v") === versionOf(name) || name.startsWith("fonts/")
  // Another version's address must never keep these bytes: that version may be installed again.
  const changing = folder === undefined ? "no-cache" : "no-store"
  w.headers.set("Cache-Control", immutable ? "public, max-age=31536000, immutable" : changing)
  if (!type.startsWith("text/") && type !== "image/svg+xml") return w.write(bytes)
  w.headers.set("Vary", "Accept-Encoding")
  if (!r.header("Accept-Encoding").includes("gzip")) return w.write(bytes)
  w.headers.set("Content-Encoding", "gzip")
  w.write(cached(gzipped, name, () => new Uint8Array(gzipSync(bytes, { level: 9 }))))
}
