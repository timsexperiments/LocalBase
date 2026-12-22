// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Turns an import request into a plan without downloading weights (internal/acquire/resolve.go):
 * Hugging Face repositories at an immutable commit, direct HTTP(S) URLs, and local files.
 */
import { Effect } from "effect"
import * as fs from "node:fs"
import { basename, dirname, join, resolve as absolute } from "node:path"
import { inspectFileSync } from "../models/inspect.ts"
import * as J from "../models/json.ts"
import {
  artifact,
  HASH_AUTHORITATIVE,
  HASH_USER,
  of,
  ROLE_PROJECTOR,
  ROLE_WEIGHTS,
  SOURCE_PINNED,
  source,
  validId,
  variant
} from "../models/model.ts"
import { parse as goParse } from "../obs/url.ts"
import { quoted } from "../termsafe/termsafe.ts"
import { SIDECARS } from "../store/walFiles.ts"
import * as netguard from "../netguard/netguard.ts"
import {
  CODE_LOCAL_PATH,
  type Client,
  importPolicy,
  LOCAL_PATH_MESSAGE,
  newClient,
  redactErr,
  RefusedError,
  refusal
} from "./client.ts"
import { CODE_TOO_MANY, MAX_PLAN_FILES } from "./limits.ts"
import {
  CUSTOM_SOURCE_WARNING,
  INSECURE_HTTP_WARNING,
  plan,
  type Plan,
  plannedFile,
  type PlannedFile,
  WARN_CUSTOM_SOURCE,
  WARN_INSECURE_HTTP,
  WARN_LOCAL_FILE,
  WARN_UNKNOWN_SIZE
} from "./plan.ts"
import {
  AcquireError,
  allows,
  hfEndpoint,
  hfTokenOrigins,
  loadProfiles,
  origin as originOf,
  type Profile,
  redactorFor,
  redactUrl
} from "./profiles.ts"
import {
  base,
  cleanFilename,
  deriveId,
  dispositionFilename,
  escapePath,
  lowerCase,
  HF_REPO_RE,
  joinRepoPath,
  parseHfUrl,
  pathEscape,
  refused,
  roleFor,
  SHA256_RE,
  SHARD_RE,
  shardName,
  stem
} from "./resolveText.ts"
import { compareBytes } from "../shared/order.ts"

/** An import request. */
export interface Request {
  /** hf:org/repo, https://huggingface.co/org/repo[/blob/rev/file], https://..., http://..., or a local path */
  readonly source: string
  /** HF: files in the repo to fetch (weights; companions are added) */
  readonly files?: ReadonlyArray<string>
  /** HF: branch, tag or commit; resolved to a commit */
  readonly revision?: string
  /** a trusted checksum for a single-file source */
  readonly sha256?: string
  readonly authProfile?: string
  readonly allowHttp?: boolean
  /** Lets a download reach private addresses, for a LAN mirror. */
  readonly allowPrivate?: boolean
  /** Lets source be a path on this machine. */
  readonly allowLocal?: boolean
  /** The person asking is at this computer, using the CLI, so a refusal can say which setting would allow it. */
  readonly onHost?: boolean
  /** The person has accepted the custom-source warning. A custom source is not contacted before that. */
  readonly confirmed?: boolean
  /** model id; derived when empty */
  readonly id?: string
  readonly name?: string
  /** when the source does not say */
  readonly task?: string
  readonly hfToken?: string
  /** The most files one import can fetch; 0 is MAX_PLAN_FILES (tests). */
  readonly maxFiles?: number
}

/** A request with every field filled, as Go's struct is. */
interface Req {
  readonly source: string
  readonly files: ReadonlyArray<string>
  readonly revision: string
  readonly sha256: string
  readonly authProfile: string
  readonly allowHttp: boolean
  readonly allowPrivate: boolean
  readonly allowLocal: boolean
  readonly onHost: boolean
  readonly confirmed: boolean
  readonly id: string
  readonly name: string
  readonly task: string
  readonly hfToken: string
  readonly maxFiles: number
  readonly hfOrigins: ReadonlyArray<string>
  readonly endpoint: string
}

const fail = (message: string) => new AcquireError({ message })

const PIPELINE_TASKS: Readonly<Record<string, string>> = {
  "text-generation": "chat",
  "image-text-to-text": "chat",
  "feature-extraction": "embeddings",
  "sentence-similarity": "embeddings",
  "automatic-speech-recognition": "transcription",
  "text-to-speech": "speech",
  "text-to-image": "image",
  "image-to-image": "image",
  "text-to-video": "video",
  "image-to-video": "video"
}

// ---- Hugging Face

interface HfLfs {
  readonly sha256: string
  readonly size: number
}
interface HfSibling {
  readonly rfilename: string
  readonly size: number
  readonly lfs: HfLfs | undefined
}
interface HfGguf {
  readonly architecture: string
  readonly context_length: number
}
interface HfInfo {
  readonly sha: string
  readonly pipeline_tag: string
  readonly gguf: HfGguf | undefined
  readonly cardData: { readonly license: J.JValue }
  readonly siblings: ReadonlyArray<HfSibling>
}

const hfInfoCodec: J.Codec<HfInfo> = J.struct<HfInfo>("hfInfo", "acquire.hfInfo", {
  sha: J.field(J.string),
  pipeline_tag: J.field(J.string),
  gguf: J.field(
    J.ptr(
      J.struct<HfGguf>(
        "",
        'struct { Architecture string "json:\\"architecture\\""; ContextLength int "json:\\"context_length\\"" }',
        {
          architecture: J.field(J.string),
          context_length: J.field(J.int("int"))
        }
      )
    )
  ),
  cardData: J.field(
    J.struct<{ readonly license: J.JValue }>("", "struct { License interface {} }", { license: J.field(J.anyValue) })
  ),
  siblings: J.field(
    J.slice(
      J.struct<HfSibling>("", "struct { RFilename string; Size int64; LFS *struct { SHA256 string; Size int64 } }", {
        rfilename: J.field(J.string),
        size: J.field(J.int("int64")),
        lfs: J.field(
          J.ptr(
            J.struct<HfLfs>("", "struct { SHA256 string; Size int64 }", {
              sha256: J.field(J.string),
              size: J.field(J.int("int64"))
            })
          )
        )
      })
    )
  )
})

const MAX_INFO_BYTES = 32 << 20

/** Reads at most limit bytes of a body, dropping the rest. */
const readLimited = async (res: Response, limit: number): Promise<Uint8Array> => {
  const reader = res.body?.getReader()
  if (reader === undefined) return new Uint8Array()
  const chunks: Array<Uint8Array> = []
  let total = 0
  while (total < limit) {
    const { done, value } = await reader.read()
    if (done) break
    const take = value.subarray(0, Math.min(value.length, limit - total))
    chunks.push(take)
    total += take.length
  }
  await reader.cancel().catch(() => {})
  return Buffer.concat(chunks)
}

/** The first JSON value in bytes, as json.Decoder.Decode reads it: undefined when it doesn't decode. */
const decodeFirst = (bytes: Uint8Array): HfInfo | undefined => {
  const text = new TextDecoder().decode(bytes)
  // json.Decoder stops after the first value; a full parse is tried first, then the longest prefix
  // that is one value.
  let { value, err } = J.unmarshal(text, hfInfoCodec)
  if (
    err !== undefined &&
    err.message.startsWith("invalid character") &&
    err.message.includes("after top-level value")
  ) {
    const end = topLevelEnd(text)
    if (end > 0) ({ value, err } = J.unmarshal(text.slice(0, end), hfInfoCodec))
  }
  return err === undefined ? value : undefined
}

/** Where the first top-level object or array of text ends, or 0. */
const topLevelEnd = (text: string): number => {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === "\\") i++
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === "{" || c === "[") depth++
    else if (c === "}" || c === "]") {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return 0
}

const isGguf = (n: string) => lowerCase(n).endsWith(".gguf")
const isProjector = (n: string) => isGguf(n) && lowerCase(base(n)).includes("mmproj")

const resolveHf = Effect.fn("acquire.resolveHf")(function* (
  repo: string,
  file: string,
  req: Req,
  profile: Profile | undefined
) {
  if (!HF_REPO_RE.test(repo)) return yield* fail(`${quoted(repo)} is not a Hugging Face repository (owner/name)`)
  const rev = req.revision === "" ? "main" : req.revision
  const client = yield* newClient(profile, req.hfToken, req.hfOrigins, req.allowPrivate, req.endpoint)
  const api = `${req.endpoint}/api/models/${repo}/revision/${pathEscape(rev)}?blobs=true`
  const answer = yield* send(client, api, { Accept: "application/json" }, undefined)
  const status = answer.response.status
  if (status !== 200) answer.response.body?.cancel().catch(() => {})
  if (status === 401 || status === 403) {
    return yield* fail(
      `Hugging Face refused access to ${repo} (HTTP ${status}); it may be gated or private: accept its terms and save a token`
    )
  }
  if (status === 404) return yield* fail(`Hugging Face has no repository ${repo} at revision ${rev}`)
  if (status !== 200) return yield* fail(`Hugging Face answered HTTP ${status} for ${repo}`)
  const body = yield* Effect.tryPromise({
    try: () => readLimited(answer.response, MAX_INFO_BYTES),
    catch: () => fail("Hugging Face returned no immutable commit for that revision")
  })
  const info = decodeFirst(body)
  if (info === undefined || !/^[0-9a-f]{40}$/.test(info.sha)) {
    return yield* fail("Hugging Face returned no immutable commit for that revision")
  }
  const p = plan({
    kind: "huggingface",
    origin: originOf(req.endpoint) ?? "",
    revision: info.sha,
    display: `hf:${repo}@${info.sha}`,
    task: PIPELINE_TASKS[info.pipeline_tag] ?? "",
    warnings: []
  })
  if (info.cardData.license.t === "string") p.license = info.cardData.license.v
  if (info.gguf !== undefined) {
    p.preview = {
      ...p.preview,
      format: of("gguf", SOURCE_PINNED),
      ...(info.gguf.architecture !== "" ? { architecture: of(info.gguf.architecture, SOURCE_PINNED) } : {}),
      ...(info.gguf.context_length > 0 ? { contextLength: of(info.gguf.context_length, SOURCE_PINNED) } : {})
    }
  }
  const sibs = info.siblings.map((s) => ({
    name: s.rfilename,
    size: s.lfs !== undefined && s.lfs.size > 0 ? s.lfs.size : s.size,
    sha256: s.lfs !== undefined ? s.lfs.sha256.toLowerCase() : ""
  }))
  const byName = new Map(sibs.map((s) => [s.name, s]))
  let files = file !== "" ? [file, ...req.files] : [...req.files]
  if (files.length === 0) {
    // Weight sets in the repository: single GGUFs and split sets.
    const sets = sibs
      .filter((s) => isGguf(s.name) && !isProjector(s.name))
      .filter((s) => {
        const m = SHARD_RE.exec(base(s.name))
        return m === null || m[2] === "00001"
      })
      .map((s) => s.name)
    if (sets.length === 1) files = sets
    else if (sets.length > 1) {
      p.choices = sets.sort(compareBytes)
      p.id = deriveId(base(repo))
      p.name = base(repo)
      return p
    } else {
      // A non-GGUF repository: its data files (weights, configs, tokenizers), never code or pickles.
      files = sibs
        .map((s) => s.name)
        .filter((n) => !refused(n) && !base(n).startsWith(".") && lowerCase(base(n)) !== "readme.md")
      if (files.length === 0) return yield* fail(`${repo} has no model files LocalBase can download`)
    }
  }
  const add = (name: string, role: string, required: boolean): AcquireError | undefined => {
    if (refused(name)) return fail(`${name} is code or a pickle, which LocalBase never downloads`)
    const s = byName.get(name)
    if (s === undefined) return fail(`${repo} has no file ${name} at ${info.sha}`)
    if (p.files.some((f) => f.source.path === name)) return undefined
    const b = base(name)
    if (p.files.some((f) => f.filename === b)) return fail(`two files are both named ${b}; import them separately`)
    p.files.push(
      plannedFile({
        filename: b,
        role,
        required,
        sizeBytes: s.size,
        source: source({ kind: "huggingface", repo, revision: info.sha, path: name, authProfile: req.authProfile }),
        fetchUrl: `${req.endpoint}/${repo}/resolve/${info.sha}/${escapePath(name)}`,
        ...(s.sha256 !== "" ? { sha256: s.sha256, hashTrust: HASH_AUTHORITATIVE } : {})
      })
    )
    return undefined
  }
  for (const f of files) {
    const err = add(f, roleFor(f), true)
    if (err !== undefined) return yield* err
    // The other shards of a split set.
    const m = SHARD_RE.exec(base(f))
    if (m !== null) {
      const n = Number(m[3])
      const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "."
      for (let i = 1; i <= n; i++) {
        const shard = add(joinRepoPath(dir, shardName(m[1] ?? "", i, n)), ROLE_WEIGHTS, true)
        if (shard !== undefined) return yield* fail(`incomplete split set: ${shard.message}`)
      }
    }
  }
  // A single projector next to GGUF weights is the vision/audio companion.
  const first = files[0] ?? ""
  if (files.length > 0 && isGguf(first) && !isProjector(first)) {
    const projectors = sibs.filter((s) => isProjector(s.name)).map((s) => s.name)
    const only = projectors[0]
    if (projectors.length === 1 && only !== undefined) {
      const err = add(only, ROLE_PROJECTOR, false)
      if (err !== undefined) return yield* err
    }
  }
  if (req.sha256 !== "") {
    const only = p.files[0]
    if (p.files.length !== 1 || only === undefined) {
      return yield* fail("--sha256 applies to a single file; this import has several")
    }
    if (only.sha256 !== "" && only.sha256 !== req.sha256) {
      return yield* fail("the checksum you gave differs from the one Hugging Face publishes for this file")
    }
    only.sha256 = req.sha256
    only.hashTrust = HASH_USER
  }
  p.id = deriveId(base(first))
  p.name = stem(base(first))
  return p
})

/** Sends one request through the import client, its failures redacted. */
const send = (
  client: Client,
  url: string,
  headers: Readonly<Record<string, string>>,
  red: ReturnType<typeof redactorFor> | undefined
) =>
  Effect.gen(function* () {
    const abort = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (c, exit) => Effect.sync(() => (exit._tag === "Failure" ? c.abort() : undefined))
    )
    return yield* Effect.tryPromise({
      // Go's ResponseHeaderTimeout: 60 s for the answer.
      try: () => client(url, { headers, signal: abort.signal, idleMs: 60_000 }),
      catch: (e) => redactErr(e, red)
    })
  }).pipe(Effect.scoped)

// ---- direct URLs

const resolveUrl = Effect.fn("acquire.resolveUrl")(function* (raw: string, req: Req, profile: Profile | undefined) {
  const u = goParse(raw)
  if (u === undefined || u.host === "") return yield* fail("that is not a valid URL")
  if (u.hasUser) return yield* fail("put credentials in an auth profile, not in the URL")
  const origin = originOf(raw) ?? ""
  const p = plan({
    kind: "url",
    origin,
    custom: true,
    display: redactUrl(raw),
    warnings: [{ code: WARN_CUSTOM_SOURCE, text: CUSTOM_SOURCE_WARNING }]
  })
  if (u.scheme === "http") {
    if (!req.allowHttp) {
      return yield* fail("this is a plain HTTP address; confirm the insecure transfer (--allow-http) to continue")
    }
    p.warnings.push({ code: WARN_INSECURE_HTTP, text: INSECURE_HTTP_WARNING })
  }
  if (profile !== undefined && !allows(profile, origin)) {
    return yield* fail(`auth profile ${profile.id} is not allowed for ${origin}; add the origin to the profile`)
  }
  // A destination that can be refused now is refused before the confirmation.
  let whatwg: URL
  try {
    whatwg = new URL(raw)
  } catch {
    return yield* fail("that is not a valid URL")
  }
  const blocked = netguard.checkUrl(importPolicy(req.allowPrivate, req.endpoint), whatwg)
  if (blocked !== undefined) return yield* blocked
  let size = 0
  let name = base(u.path)
  if (req.confirmed) {
    // nothing contacts a custom source until then
    const client = yield* newClient(profile, "", [], req.allowPrivate, req.endpoint)
    const answer = yield* send(client, raw, { Range: "bytes=0-0" }, redactorFor(profile))
    const res = answer.response
    yield* Effect.promise(() => readLimited(res, 1 << 16).catch(() => new Uint8Array()))
    if (res.status === 206) {
      const cr = res.headers.get("content-range") ?? ""
      const slash = cr.lastIndexOf("/")
      if (cr !== "" && slash >= 0) size = parseInt64(cr.slice(slash + 1))
    } else if (res.status === 200) {
      if ((res.headers.get("content-encoding") ?? "") === "")
        size = parseInt64(res.headers.get("content-length") ?? "-1", -1)
    } else {
      return yield* fail(`${origin} answered HTTP ${res.status}`)
    }
    const disposed = dispositionFilename(res.headers.get("content-disposition") ?? "")
    if (disposed !== "") name = base(disposed)
  }
  name = cleanFilename(name, "_")
  if (name === "" || name === "." || name === "/" || name === "_") name = "model.bin"
  if (refused(name)) return yield* fail(`${name} is code or a pickle, which LocalBase never downloads`)
  if (size < 0) size = 0
  p.files = [
    plannedFile({
      filename: name,
      role: ROLE_WEIGHTS,
      required: true,
      sizeBytes: size,
      source: source({ kind: "url", url: redactUrl(raw), authProfile: req.authProfile }),
      fetchUrl: raw,
      ...(req.sha256 !== "" ? { sha256: req.sha256, hashTrust: HASH_USER } : {})
    })
  ]
  p.id = deriveId(name)
  p.name = stem(name)
  return p
})

/** strconv.ParseInt(s, 10, 64), or otherwise when it fails. */
const parseInt64 = (s: string, otherwise = 0): number => {
  if (!/^[+-]?[0-9]+$/.test(s)) return otherwise
  const n = BigInt(s)
  return n >= -(1n << 63n) && n < 1n << 63n ? Number(n) : otherwise
}

// ---- local files

/** Whether a file is the root's database or one of the files beside it, by what it is, not its name. */
const partOfOwnDatabase = (rootDir: string, info: fs.BigIntStats): boolean => {
  const db = join(rootDir, "local-base.db")
  for (const suffix of ["", ...SIDECARS]) {
    try {
      const own = fs.statSync(db + suffix, { bigint: true })
      if (own.dev === info.dev && own.ino === info.ino) return true
    } catch {
      // not there
    }
  }
  return false
}

const ownDatabaseError = (name: string) => fail(`${name} is part of LocalBase's own database, so it can't be imported.`)

const statOrUndefined = (p: string): fs.BigIntStats | undefined => {
  try {
    return fs.statSync(p, { bigint: true })
  } catch {
    return undefined
  }
}

const resolveLocal = Effect.fn("acquire.resolveLocal")(function* (rootDir: string, src: string, req: Req) {
  const abs = absolute(src)
  const info = statOrUndefined(abs)
  if (info === undefined || !info.isFile()) {
    return yield* fail(`${src} is not a file, a URL or a Hugging Face repository`)
  }
  const name = basename(abs)
  if (partOfOwnDatabase(rootDir, info)) return yield* ownDatabaseError(name)
  if (refused(name)) return yield* fail(`${name} is code or a pickle, which LocalBase never imports`)
  const p = plan({
    kind: "local",
    origin: "file://",
    display: abs,
    warnings: [
      {
        code: WARN_LOCAL_FILE,
        text: "LocalBase copies this file; it cannot tell where it came from. Import files you trust."
      }
    ]
  })
  const pf = plannedFile({
    filename: cleanFilename(name, "_"),
    role: ROLE_WEIGHTS,
    required: true,
    sizeBytes: Number(info.size),
    source: source({ kind: "local", path: abs }),
    local: abs,
    ...(req.sha256 !== "" ? { sha256: req.sha256, hashTrust: HASH_USER } : {})
  })
  // Other shards of a split GGUF next to it come along.
  const m = SHARD_RE.exec(name)
  if (m !== null) {
    const n = Number(m[3])
    pf.filename = name
    p.files.push(pf)
    for (let i = 1; i <= n; i++) {
      const other = shardName(m[1] ?? "", i, n)
      if (other === name) continue
      const op = join(dirname(abs), other)
      const oi = statOrUndefined(op)
      if (oi === undefined) return yield* fail(`incomplete split set: ${other} is missing next to ${name}`)
      if (partOfOwnDatabase(rootDir, oi)) return yield* ownDatabaseError(other)
      p.files.push(
        plannedFile({
          filename: other,
          role: ROLE_WEIGHTS,
          required: true,
          sizeBytes: Number(oi.size),
          source: source({ kind: "local", path: op }),
          local: op
        })
      )
    }
    p.files.sort((a, b) => compareBytes(a.filename, b.filename))
  } else {
    p.files = [pf]
  }
  const first = p.files[0] ?? pf
  const ff = inspectFileSync(first.local)
  if (ff.refused) return yield* fail(`${first.filename} cannot be imported: ${ff.problem}`)
  p.preview = variant({
    format: ff.format,
    architecture: ff.architecture,
    precision: ff.precision,
    contextLength: ff.contextLength
  })
  p.id = deriveId(name)
  p.name = stem(name)
  return p
})

// ---- the request

/** Turns a request into a plan without downloading weights. */
export const resolve = Effect.fn("acquire.resolve")(function* (rootDir: string, request: Request) {
  let profile: Profile | undefined
  const authProfile = request.authProfile ?? ""
  if (authProfile !== "") {
    const ps = yield* loadProfiles(rootDir)
    profile = ps.get(authProfile)
    if (profile === undefined) {
      const invalid = ps.invalidError(authProfile)
      if (invalid !== undefined) return yield* invalid
      return yield* fail(`auth profile ${quoted(authProfile)} does not exist`)
    }
  }
  let sha256 = request.sha256 ?? ""
  if (sha256 !== "") {
    sha256 = sha256.trim().toLowerCase()
    if (!SHA256_RE.test(sha256)) return yield* fail("--sha256 must be 64 hexadecimal characters")
  }
  const endpoint = yield* hfEndpoint
  let req: Req = {
    source: request.source,
    files: request.files ?? [],
    revision: request.revision ?? "",
    sha256,
    authProfile,
    allowHttp: request.allowHttp ?? false,
    allowPrivate: request.allowPrivate ?? false,
    allowLocal: request.allowLocal ?? false,
    onHost: request.onHost ?? false,
    confirmed: request.confirmed ?? false,
    id: request.id ?? "",
    name: request.name ?? "",
    task: request.task ?? "",
    hfToken: request.hfToken ?? "",
    maxFiles: request.maxFiles ?? 0,
    hfOrigins: yield* hfTokenOrigins(rootDir),
    endpoint
  }
  const src = req.source.trim()
  let resolved: Effect.Effect<Plan, unknown>
  if (src.startsWith("hf:")) resolved = resolveHf(src.slice(3), "", req, profile)
  else if (src.startsWith(endpoint + "/") || src.startsWith("https://huggingface.co/")) {
    const { repo, file, rev } = parseHfUrl(src)
    if (rev !== "" && req.revision === "") req = { ...req, revision: rev }
    resolved = resolveHf(repo, file, req, profile)
  } else if (src.startsWith("https://") || src.startsWith("http://")) resolved = resolveUrl(src, req, profile)
  else if (HF_REPO_RE.test(src) && !(req.allowLocal && fs.existsSync(src))) resolved = resolveHf(src, "", req, profile)
  else if (!req.allowLocal) return yield* new RefusedError({ code: CODE_LOCAL_PATH, message: LOCAL_PATH_MESSAGE })
  else resolved = resolveLocal(rootDir, src, req)
  const p = yield* resolveTyped(resolved, req.onHost)
  p.profile = profile
  p.hfToken = req.hfToken
  p.hfOrigins = req.hfOrigins
  p.allowPrivate = req.allowPrivate
  p.onHost = req.onHost
  if (req.name !== "") p.name = req.name
  if (req.id !== "") p.id = req.id
  if (!validId(p.id)) {
    return yield* fail(
      `model id ${quoted(p.id)} must be lowercase letters, digits, '.', '_' or '-' (set one with --id)`
    )
  }
  if (req.task !== "") p.task = req.task
  const maxFiles = req.maxFiles > 0 ? req.maxFiles : MAX_PLAN_FILES
  if (p.files.length > maxFiles) {
    return yield* new RefusedError({
      code: CODE_TOO_MANY,
      message: `This has ${p.files.length} files, more than one import can take (${maxFiles}).`
    })
  }
  p.sizeKnown = p.files.every((f) => f.sizeBytes > 0)
  p.totalBytes = p.files.reduce((n, f) => n + f.sizeBytes, 0)
  p.preview = {
    ...p.preview,
    id: "preview",
    artifacts:
      p.files.length === 0
        ? p.preview.artifacts
        : p.files.map((f: PlannedFile) =>
            artifact({ filename: f.filename, role: f.role, required: f.required, sizeBytes: f.sizeBytes })
          )
  }
  if (!p.sizeKnown && p.files.length > 0) {
    p.warnings.push({
      code: WARN_UNKNOWN_SIZE,
      text: "The source does not report the size of every file; it is checked after download."
    })
  }
  return p
})

/** What resolving can fail with, after a refused destination is turned into what the person is told. */
export type ResolveError = AcquireError | RefusedError | netguard.BlockedError

const resolveTyped = (e: Effect.Effect<Plan, unknown>, onHost: boolean): Effect.Effect<Plan, ResolveError> =>
  Effect.mapError(e, (err): ResolveError => {
    const out = refusal(err, onHost)
    if (out instanceof RefusedError || out instanceof AcquireError || out instanceof netguard.BlockedError) return out
    return new AcquireError({ message: out instanceof Error ? out.message : String(out), cause: out })
  })
