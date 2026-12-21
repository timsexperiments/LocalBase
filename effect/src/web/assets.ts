// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The UI's embedded files (Go's `//go:embed static`, `templates/*.html`, `css/theme.css`). Each static
 * file is imported `with { type: "file" }`, so `bun build --compile` puts it in the binary and the
 * import is a path Bun.file reads from there (or from the repository when run from source).
 * test/web/assets.test.ts checks this list against internal/web/static.
 */
import s0 from "../../../internal/web/static/app.css" with { type: "file" }
import s1 from "../../../internal/web/static/brand/app-icon-180.png" with { type: "file" }
import s2 from "../../../internal/web/static/brand/app-icon-192.png" with { type: "file" }
import s3 from "../../../internal/web/static/brand/app-icon-512.png" with { type: "file" }
import s4 from "../../../internal/web/static/brand/app-icon.svg" with { type: "file" }
import s5 from "../../../internal/web/static/brand/favicon.svg" with { type: "file" }
import s6 from "../../../internal/web/static/brand/manifest.webmanifest" with { type: "file" }
import s7 from "../../../internal/web/static/brand/mark-dark.svg" with { type: "file" }
import s8 from "../../../internal/web/static/brand/mark-light.svg" with { type: "file" }
import s9 from "../../../internal/web/static/brand/mark-mono.svg" with { type: "file" }
import s10 from "../../../internal/web/static/fonts/LICENSE-figtree.txt" with { type: "file" }
import s11 from "../../../internal/web/static/fonts/LICENSE-newsreader.txt" with { type: "file" }
import s12 from "../../../internal/web/static/fonts/figtree-latin-wght-v1.woff2" with { type: "file" }
import s13 from "../../../internal/web/static/fonts/newsreader-latin-wght-v1.woff2" with { type: "file" }
import s14 from "../../../internal/web/static/js/admin.js" with { type: "file" }
import s15 from "../../../internal/web/static/js/attachments.js" with { type: "file" }
import s16 from "../../../internal/web/static/js/audio.js" with { type: "file" }
import s17 from "../../../internal/web/static/js/chat-core.js" with { type: "file" }
import s18 from "../../../internal/web/static/js/chat.js" with { type: "file" }
import s19 from "../../../internal/web/static/js/connect.js" with { type: "file" }
import s20 from "../../../internal/web/static/js/decision-read.js" with { type: "file" }
import s21 from "../../../internal/web/static/js/decisions.js" with { type: "file" }
import s22 from "../../../internal/web/static/js/dictation.js" with { type: "file" }
import s23 from "../../../internal/web/static/js/discover.js" with { type: "file" }
import s24 from "../../../internal/web/static/js/generation.js" with { type: "file" }
import s25 from "../../../internal/web/static/js/icon-names.js" with { type: "file" }
import s26 from "../../../internal/web/static/js/image.js" with { type: "file" }
import s27 from "../../../internal/web/static/js/lab-prompt.js" with { type: "file" }
import s28 from "../../../internal/web/static/js/lab.js" with { type: "file" }
import s29 from "../../../internal/web/static/js/markdown.js" with { type: "file" }
import s30 from "../../../internal/web/static/js/person.js" with { type: "file" }
import s31 from "../../../internal/web/static/js/requests.js" with { type: "file" }
import s32 from "../../../internal/web/static/js/runs.js" with { type: "file" }
import s33 from "../../../internal/web/static/js/search-core.js" with { type: "file" }
import s34 from "../../../internal/web/static/js/search.js" with { type: "file" }
import s35 from "../../../internal/web/static/js/session.js" with { type: "file" }
import s36 from "../../../internal/web/static/js/settings.js" with { type: "file" }
import s37 from "../../../internal/web/static/js/shell.js" with { type: "file" }
import s38 from "../../../internal/web/static/js/speech.js" with { type: "file" }
import s39 from "../../../internal/web/static/js/tools.js" with { type: "file" }
import s40 from "../../../internal/web/static/js/transcribe.js" with { type: "file" }
import s41 from "../../../internal/web/static/js/video.js" with { type: "file" }
import s42 from "../../../internal/web/static/js/voices.js" with { type: "file" }
import s43 from "../../../internal/web/static/vendor/PINS" with { type: "file" }
import s44 from "../../../internal/web/static/vendor/htmx-2.0.10.min.js" with { type: "file" }
import s45 from "../../../internal/web/static/vendor/htmx-LICENSE" with { type: "file" }
import t_admin from "../../../internal/web/templates/admin.html" with { type: "text" }
import t_backends from "../../../internal/web/templates/backends.html" with { type: "text" }
import t_chat from "../../../internal/web/templates/chat.html" with { type: "text" }
import t_connect from "../../../internal/web/templates/connect.html" with { type: "text" }
import t_details from "../../../internal/web/templates/details.html" with { type: "text" }
import t_forbidden from "../../../internal/web/templates/forbidden.html" with { type: "text" }
import t_get from "../../../internal/web/templates/get.html" with { type: "text" }
import t_import from "../../../internal/web/templates/import.html" with { type: "text" }
import t_lab from "../../../internal/web/templates/lab.html" with { type: "text" }
import t_layout from "../../../internal/web/templates/layout.html" with { type: "text" }
import t_library from "../../../internal/web/templates/library.html" with { type: "text" }
import t_localsignin from "../../../internal/web/templates/localsignin.html" with { type: "text" }
import t_noaccess from "../../../internal/web/templates/noaccess.html" with { type: "text" }
import t_notfound from "../../../internal/web/templates/notfound.html" with { type: "text" }
import t_parts from "../../../internal/web/templates/parts.html" with { type: "text" }
import t_running from "../../../internal/web/templates/running.html" with { type: "text" }
import t_settings from "../../../internal/web/templates/settings.html" with { type: "text" }
import t_studio from "../../../internal/web/templates/studio.html" with { type: "text" }
import t_usage from "../../../internal/web/templates/usage.html" with { type: "text" }
import t_voices from "../../../internal/web/templates/voices.html" with { type: "text" }
import t_welcome from "../../../internal/web/templates/welcome.html" with { type: "text" }
import themeText from "../../../internal/web/css/theme.css" with { type: "text" }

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
  ["js/discover.js", s23],
  ["js/generation.js", s24],
  ["js/icon-names.js", s25],
  ["js/image.js", s26],
  ["js/lab-prompt.js", s27],
  ["js/lab.js", s28],
  ["js/markdown.js", s29],
  ["js/person.js", s30],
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
  ["vendor/PINS", s43],
  ["vendor/htmx-2.0.10.min.js", s44],
  ["vendor/htmx-LICENSE", s45]
]

// Bun imports an HTML file `with { type: "text" }` as its text; bun-types types it as an HTML bundle.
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
  "voices.html": text(t_voices),
  "welcome.html": text(t_welcome)
}

/** css/theme.css, which the browser bar colors are read from. */
export const THEME_CSS: string = themeText
