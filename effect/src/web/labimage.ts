// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Image studio (labimage.go, DESIGN §22.16). A batch is one run with n pictures and consecutive
 * seeds. The page always picks the seed, so every result can show it and repeat it. A look only adds
 * words to the prompt and the negative prompt; an edit starts from a kept picture.
 */
import { randomInt } from "node:crypto"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { capabilitiesFor, has } from "../runtime/capabilities.ts"
import { type UI, apiError, goJSON } from "./core.ts"
import { type Req, type Res } from "./http.ts"
import { labOutcome, ownerOf, results } from "./lab.ts"
import { decodeStarted, labItem, notesOf, pictureOf, runsServed } from "./labruns.ts"
import { multipartBody } from "./multipart.ts"

/** A shape and resolution, as the sizes the API accepts. */
export const IMAGE_SHAPES: Readonly<Record<string, { readonly standard: string; readonly large: string }>> = {
  square: { standard: "512x512", large: "1024x1024" },
  portrait: { standard: "512x768", large: "768x1024" },
  landscape: { standard: "768x512", large: "1024x768" }
}

/** A named set of words added to a prompt. */
export interface ImageLook {
  readonly ID: string
  readonly Name: string
  readonly Add: string
  readonly Avoid: string
}

export const IMAGE_LOOKS: ReadonlyArray<ImageLook> = [
  { ID: "", Name: "Plain", Add: "", Avoid: "" },
  {
    ID: "photo",
    Name: "Photo",
    Add: "photograph, natural light, realistic detail",
    Avoid: "illustration, painting, cartoon"
  },
  {
    ID: "illustration",
    Name: "Illustration",
    Add: "digital illustration, clean shapes, soft shading",
    Avoid: "photograph"
  },
  {
    ID: "watercolor",
    Name: "Watercolor",
    Add: "watercolor painting, soft edges, paper texture",
    Avoid: "photograph, hard edges"
  },
  {
    ID: "render",
    Name: "3D render",
    Add: "3D render, clay model, smooth plastic materials, bright soft studio lighting, simple background",
    Avoid: "photograph, realistic, dark, film grain, flat illustration"
  },
  {
    ID: "line",
    Name: "Line art",
    Add: "black ink line drawing, pen outlines only, white background, monochrome, coloring book page",
    Avoid: "color, photograph, realistic, shading, gray, gradient"
  },
  {
    ID: "cinematic",
    Name: "Cinematic",
    Add: "cinematic still, dramatic lighting, shallow depth of field",
    Avoid: "illustration, cartoon"
  }
]

/** How far an edit may move from its starting picture. Strength is the API's: higher keeps less. */
export interface ImageChange {
  readonly ID: string
  readonly Name: string
  readonly Label: string
  readonly Note: string
  readonly Strength: string
}

export const IMAGE_CHANGES: ReadonlyArray<ImageChange> = [
  { ID: "little", Name: "A little", Label: "Change a little", Note: "Keeps most of the picture", Strength: "0.35" },
  { ID: "some", Name: "Some", Label: "Change some", Note: "Keeps its layout and redraws the rest", Strength: "0.6" },
  { ID: "lot", Name: "A lot", Label: "Change a lot", Note: "Keeps only a rough idea of it", Strength: "0.85" }
]

export const changeByID = (id: string): ImageChange =>
  IMAGE_CHANGES.find((c) => c.ID === id) ?? (IMAGE_CHANGES[1] as ImageChange)

export const lookByID = (id: string): ImageLook => IMAGE_LOOKS.find((l) => l.ID === id) ?? (IMAGE_LOOKS[0] as ImageLook)

/** What a picture was asked for, kept with its result so it can be repeated. */
export interface ImageRequest {
  Prompt: string
  Avoid: string
  Size: string
  Model: string
  Look: string
  Seed: number
  N: number
  Steps: string
  /** An edit: the result it starts from, and how far to move. */
  Source: string
  Change: string
}

/** words is the prompt and the negative prompt, with the look's words added. */
export const words = (q: ImageRequest): { prompt: string; avoid: string } => {
  const look = lookByID(q.Look)
  let prompt = q.Prompt
  let avoid = q.Avoid
  if (look.Add !== "") prompt += ", " + look.Add
  if (look.Avoid !== "") avoid = trimSet(avoid + ", " + look.Avoid, ", ")
  return { prompt, avoid }
}

/** Go's strings.Trim. */
const trimSet = (s: string, cut: string): string => {
  let a = 0
  let b = s.length
  while (a < b && cut.includes(s[a] as string)) a++
  while (b > a && cut.includes(s[b - 1] as string)) b--
  return s.slice(a, b)
}

/** imageBody is the generation request, as Go's json.Marshal of a map writes it (keys sorted). */
export const imageBody = (q: ImageRequest): Uint8Array => {
  const { prompt, avoid } = words(q)
  const req: Record<string, unknown> = { prompt, size: q.Size, response_format: "b64_json", seed: q.Seed }
  if (q.N > 1) req.n = q.N
  if (q.Model !== "") req.model = q.Model
  if (avoid !== "") req.negative_prompt = avoid
  if (q.Steps !== "") req.steps = Number(q.Steps)
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(req).sort()) sorted[k] = req[k]
  return new TextEncoder().encode(goJSON(sorted))
}

/** editBody is the same request as an edit's form: the words, the settings and the starting picture. */
export const editBody = (q: ImageRequest, picture: Uint8Array, ctype: string) => {
  const { prompt, avoid } = words(q)
  const fields: Array<{ name: string; value: string | Uint8Array; filename?: string; ctype?: string }> = []
  const field = (name: string, value: string) => {
    if (value !== "") fields.push({ name, value })
  }
  field("prompt", prompt)
  field("model", q.Model)
  field("negative_prompt", avoid)
  field("response_format", "b64_json")
  field("seed", String(q.Seed))
  field("steps", q.Steps)
  field("strength", changeByID(q.Change).Strength)
  if (q.N > 1) field("n", String(q.N))
  if (imageSizeOffered(q.Size)) field("size", q.Size)
  fields.push({ name: "image", filename: "picture", ctype, value: picture })
  return multipartBody(fields)
}

export const imageSizeOffered = (size: string): boolean =>
  Object.values(IMAGE_SHAPES).some((s) => s.standard === size || s.large === size)

/** imageEdits says whether a picture model can start from a picture, by the same answer the API goes by. */
export const imageEdits = (u: UI, id: string) =>
  Effect.gen(function* () {
    const s = u.d.catalog?.byId(id)
    if (s === undefined) return false
    const res = yield* Effect.result(capabilitiesFor(u.d.store, u.d.catalog, s, join(u.rootDir, "models", s.kind)))
    return Result.isSuccess(res) && has(res.success, "image-to-image")
  })

/** imageSize reads a PNG's or a JPEG's size (Go's image.DecodeConfig), or undefined. */
export const imageSize = (b: Uint8Array): { width: number; height: number } | undefined => {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    if (String.fromCharCode(...b.slice(12, 16)) !== "IHDR") return undefined
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let at = 2
    while (at + 4 <= b.length) {
      if (b[at] !== 0xff) return undefined
      const marker = b[at + 1] as number
      if (marker === 0xff) {
        at++
        continue
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        at += 2
        continue
      }
      const len = view.getUint16(at + 2)
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (sof && at + 9 <= b.length) return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
      at += 2 + len
    }
  }
  return undefined
}

/** editRequest builds an edit's request; the new picture keeps the starting picture's size. */
export const editRequest = (u: UI, r: Req, q: ImageRequest) =>
  Effect.gen(function* () {
    const source = results(u).get(ownerOf(u, r), q.Source)
    if (source === undefined) {
      return { msg: "The picture to edit is no longer here. Pictures stay for 30 minutes." } as const
    }
    if (u.d.catalog === undefined || !(yield* imageEdits(u, q.Model))) {
      return { msg: "This model can’t edit pictures. Choose one that can." } as const
    }
    const size = imageSize(source.body)
    if (size !== undefined) q.Size = `${size.width}x${size.height}`
    return { msg: "", ...editBody(q, source.body, source.ctype) } as const
  })

/** randomSeed leaves room for a batch: the API takes seeds up to 2^31-1. */
export const randomSeed = (): number => randomInt(0, 2147483647 - 10)

/** imageForm reads the Image studio's form; msg says what is wrong with it. */
export const imageForm = (r: Req): { q: ImageRequest; msg: string } => {
  const v = (n: string) => r.postFormValue(n)
  const q: ImageRequest = {
    Prompt: v("prompt"),
    Avoid: v("negative_prompt").trim(),
    Size: v("size"),
    Model: v("model"),
    Look: lookByID(v("look")).ID,
    Seed: -1,
    N: 0,
    Steps: "",
    Source: "",
    Change: ""
  }
  const sizes = Object.hasOwn(IMAGE_SHAPES, v("shape")) ? IMAGE_SHAPES[v("shape")] : undefined
  if (sizes !== undefined) {
    q.Size = sizes.standard
    const res = v("resolution")
    if (res === "standard" || res === "large") q.Size = sizes[res]
  }
  const seed = v("seed").trim()
  if (seed !== "") {
    const n = goParseInt(seed, 32)
    if (n === undefined || n < 0) return { q, msg: "seed must be a whole number." }
    q.Seed = n
  }
  const steps = v("steps").trim()
  if (steps !== "") {
    const n = goParseInt(steps, 64)
    if (n === undefined || n <= 0) return { q, msg: "steps must be a whole number." }
    q.Steps = String(n)
  }
  q.N = goParseInt(v("count"), 64) ?? 0
  if (![1, 2, 4].includes(q.N)) q.N = 1
  q.Source = v("source")
  if (q.Source !== "") q.Change = changeByID(v("change")).ID
  return { q, msg: "" }
}

/** Go's strconv.ParseInt(s, 10, bits) (and Atoi for 64): undefined on any error. */
export const goParseInt = (s: string, bits: 32 | 64): number | undefined => {
  if (!/^[+-]?\d+$/.test(s)) return undefined
  const n = BigInt(s)
  const max = bits === 32 ? 2n ** 31n - 1n : 2n ** 63n - 1n
  if (n > max || n < -max - 1n) return undefined
  return Number(n)
}

/** startImages starts one run for the batch and answers with its tray item; false: no runs here. */
export const startImages = (u: UI, r: Req, w: Res, q: ImageRequest) =>
  Effect.gen(function* () {
    if (!(yield* runsServed(u, r))) return false
    if (q.Seed < 0) q.Seed = randomSeed()
    let target = "/_localbase/runs/v1/images/generations"
    let ctype = "application/json"
    let body = imageBody(q)
    if (q.Source !== "") {
      target = "/_localbase/runs/v1/images/edits"
      const e = yield* editRequest(u, r, q)
      if (e.msg !== "") {
        yield* labOutcome(u, r, w, { Error: e.msg })
        return true
      }
      if ("body" in e) {
        body = e.body
        ctype = e.ctype
      }
    }
    const res = yield* u.call(r, "POST", target, ctype, body)
    const msg = apiError(res)
    if (msg !== "") {
      yield* labOutcome(u, r, w, { Error: msg })
      return true
    }
    const run = decodeStarted(res)
    if (run === undefined) {
      yield* labOutcome(u, r, w, { Error: "LocalBase did not start the request. Try again." })
      return true
    }
    const owner = ownerOf(u, r)
    notesOf(u).put(owner, run.ID, q.Prompt)
    notesOf(u).setImage(owner, run.ID, q)
    const v = yield* labItem(u, r, run)
    v.Fresh = true
    w.headers.set("HX-Retarget", "#lab-items")
    w.headers.set("HX-Reswap", "afterbegin")
    yield* u.fragment(r, w, "lab", "lab-item", v)
    return true
  })

/** labImageAgain repeats one picture of a result: Regenerate with its seed, Vary with a new one. */
export const labImageAgain = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const note = notesOf(u).get(ownerOf(u, r), r.pathValue("id"))
    const d = note?.data
    if (d === undefined || d.image === undefined) {
      return yield* labOutcome(u, r, w, {
        Error: "The settings for this picture are no longer available. Generate it again."
      })
    }
    const q: ImageRequest = { ...d.image, N: 1 }
    if (r.postFormValue("mode") === "same") {
      const p = pictureOf(d, r.postFormValue("picture"))
      if (p !== undefined) q.Seed = p.Seed
    } else q.Seed = randomSeed()
    if (!(yield* startImages(u, r, w, q))) {
      yield* labOutcome(u, r, w, { Error: "This LocalBase cannot repeat a picture yet." })
    }
  })
