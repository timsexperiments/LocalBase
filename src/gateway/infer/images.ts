// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Image generation and edits, served by sd-server. Tuning that sd-server reads from an inline
 * <sd_cpp_extra_args> block is appended to the prompt.
 */
import { Effect, Scope } from "effect"
import { HttpServerRequest } from "effect/http"
import { fittedEditSize, imageSizesFor } from "../../catalog/imageSizes.ts"
import type { Spec } from "../../catalog/spec.ts"
import { imageMimeFromMagic, type ImageDims, validateJPEG, validatePNG } from "../../mediacheck/imagecheck.ts"
import { imageLoraPath } from "../../runtime/image.ts"
import { ModelNotFoundError, NotConfiguredError } from "../../runtime/errors.ts"
import * as ApiError from "../httpx/errors.ts"
import * as hooks from "../httpx/hooks.ts"
import { readBounded, readJSON } from "../httpx/json.ts"
import { type FormPart, readMultipart } from "../httpx/multipart.ts"
import { CurrentRequestId, type Handler, leased, type ServiceLease } from "./handler.ts"
import { sdSeed } from "./imageseed.ts"
import { relay, runtimeError } from "./relay.ts"
import { Inference, logAdmissionRejection } from "./telemetry.ts"
import { Checker, EXTRA_ARGS_MARKER, imageTuning, type Obj, validateImageGeneration } from "./validate.ts"

export const IMAGE_EDIT_MAX_BYTES = 20 * 1024 * 1024
export const IMAGE_FILE_MAX_BYTES = 8 * 1024 * 1024

/** The validated tuning a request carries. */
export interface ImageTuning {
  readonly negativePrompt: string
  readonly seed?: number | undefined
  readonly steps?: number | undefined
  readonly cfgScale?: number | undefined
  readonly strength?: number | undefined
  readonly loraStrength?: number | undefined
}

export const tuningFrom = (obj: Obj): ImageTuning => {
  const num = (k: string) => (typeof obj[k] === "number" ? (obj[k] as number) : undefined) // checked
  const integer = (k: string) => {
    const f = num(k)
    return f === undefined ? undefined : Math.trunc(f)
  }
  return {
    negativePrompt: typeof obj["negative_prompt"] === "string" ? obj["negative_prompt"] : "",
    seed: integer("seed"),
    steps: integer("steps"),
    cfgScale: num("cfg_scale"),
    strength: num("strength"),
    loraStrength: num("lora_strength")
  }
}

/** The LoRA a request applies: the requested strength or the catalog default, none at strength 0. */
export interface ImageLora {
  readonly path: string
  readonly multiplier: number
}

export const imageLoraFor = (
  spec: Spec | undefined,
  modelsDir: string,
  strength: number | undefined
): ImageLora | undefined => {
  const lora = spec?.imageLaunchOptions?.lora
  if (lora === undefined) return undefined
  const path = imageLoraPath(spec, modelsDir)
  const m = strength ?? lora.defaultStrength
  return m <= 0 ? undefined : { path, multiplier: m }
}

/** Appends the sd_cpp_extra_args block. */
export const promptWithTuning = (prompt: string, t: ImageTuning, lora: ImageLora | undefined): string => {
  const extra: Record<string, unknown> = {}
  if (lora !== undefined) extra["lora"] = [{ path: lora.path, multiplier: lora.multiplier, is_high_noise: false }]
  if (t.negativePrompt !== "") extra["negative_prompt"] = t.negativePrompt
  if (t.seed !== undefined) extra["seed"] = t.seed
  if (t.strength !== undefined) extra["strength"] = t.strength
  const sample: Record<string, unknown> = {}
  if (t.steps !== undefined) sample["sample_steps"] = t.steps
  if (t.cfgScale !== undefined) sample["guidance"] = { txt_cfg: t.cfgScale }
  if (Object.keys(sample).length > 0) extra["sample_params"] = sample
  if (Object.keys(extra).length === 0) return prompt
  return `${prompt} <sd_cpp_extra_args>${JSON.stringify(extra)}</sd_cpp_extra_args>`
}

/** A lora_strength for a model that has no LoRA. */
const loraUnusable = (spec: Spec | undefined, strength: number | undefined): ApiError.ApiError | undefined => {
  if (
    strength === undefined ||
    spec === undefined ||
    spec.kind !== "image" ||
    spec.imageLaunchOptions?.lora !== undefined
  ) {
    return undefined
  }
  return ApiError.badRequest(
    `Model '${spec.modelId}' has no LoRA; lora_strength applies only to image models added with one.`,
    "lora_strength"
  )
}

/** A size the model isn't offered at. */
const sizeUnusable = (
  modelId: string,
  model: Pick<Spec, "family"> | undefined,
  size: unknown
): ApiError.ApiError | undefined => {
  const sizes = imageSizesFor(model)
  if (typeof size !== "string" || sizes.includes(size)) return undefined
  const whose = model === undefined ? "size" : `size for model '${modelId}'`
  return ApiError.badRequest(`${whose} must be one of ${sizes.join(", ")}.`, "size")
}

/** The 413 of a route with its own limit. */
export const payloadTooLargeLimit = (limit: number) =>
  new ApiError.ApiError({
    status: 413,
    type: "invalid_request_error",
    code: "payload_too_large",
    message: `Request body exceeds the ${Math.trunc(limit / (1024 * 1024))} MiB limit.`,
    headers: { connection: "close" }
  })

const activeImageModel = (h: Handler): string => h.opts.runtimes.llm.config().active["image"] ?? ""

/** Resolves and admits an image model; the lease is the scope's. */
const acquireImage = (h: Handler, scope: Scope.Closeable, model: string) =>
  Effect.gen(function* () {
    const image = h.opts.runtimes.image
    if (image === undefined) return yield* ApiError.notConfigured("Image")
    const resolved = yield* Effect.result(image.resolve(model))
    let id = ""
    if (resolved._tag === "Failure") {
      if (resolved.failure instanceof NotConfiguredError) return yield* ApiError.notConfigured("Image")
      if (resolved.failure instanceof ModelNotFoundError) return yield* ApiError.modelNotFound(model)
    } else id = resolved.success
    yield* hooks.queue
    const lease = yield* image.acquire(id).pipe(
      Effect.catch((err) =>
        Effect.gen(function* () {
          yield* logAdmissionRejection(yield* CurrentRequestId, "image", id, err)
          return yield* Effect.flip(runtimeError(err, id, "Image"))
        })
      )
    )
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => lease.release())
    )
    yield* hooks.admit
    return lease
  })

const imageTelemetry = (h: Handler, lease: ServiceLease, started: number) =>
  Effect.map(
    CurrentRequestId,
    (requestId) =>
      new Inference({
        modality: "image",
        modelId: lease.modelId,
        spec: h.opts.catalog.byId(lease.modelId),
        requestId,
        started,
        queueWaitMs: lease.waitedMs,
        active: 1,
        slots: 1,
        waiting: 0
      })
  )

/** POST /v1/images/generations. */
export const imageGeneration = (h: Handler) =>
  leased((scope) =>
    Effect.gen(function* () {
      const started = Date.now()
      const req = yield* readJSON
      const c = validateImageGeneration(req)
      if (!c.ok()) return yield* c.error()
      const tuning = tuningFrom(req)
      const model = typeof req["model"] === "string" ? req["model"] : ""
      const target = model !== "" ? model : activeImageModel(h)
      const asked = h.opts.catalog.byId(target)
      const image = h.opts.runtimes.image
      const sized = asked ?? (image === undefined ? undefined : yield* image.pictureFamily(target))
      const unusable = loraUnusable(asked, tuning.loraStrength) ?? sizeUnusable(target, sized, req["size"])
      if (unusable !== undefined) return yield* unusable
      const lease = yield* acquireImage(h, scope, model)
      for (const k of ["negative_prompt", "seed", "steps", "cfg_scale", "lora_strength"]) delete req[k]
      req["prompt"] = promptWithTuning(
        req["prompt"] as string, // validated
        tuning,
        imageLoraFor(h.opts.catalog.byId(lease.modelId), lease.target.dir, tuning.loraStrength)
      )
      const body = JSON.stringify(req)
      const t = yield* imageTelemetry(h, lease, started)
      return yield* relay(
        h,
        scope,
        lease,
        "/v1/images/generations",
        body,
        {
          kind: "image",
          interrupted: () => lease.interrupted(),
          imageSeed: sdSeed(lease.target.backend.adapter, tuning.seed)
        },
        t
      )
    })
  )

interface EditFile {
  readonly data: Uint8Array
  readonly name: string
  readonly ctype: string
}

/** POST /v1/images/edits. */
export const imageEdit = (h: Handler) =>
  leased((scope) =>
    Effect.gen(function* () {
      const started = Date.now()
      const request = yield* HttpServerRequest.HttpServerRequest
      if (Number(request.headers["content-length"] ?? "NaN") > IMAGE_EDIT_MAX_BYTES) {
        return yield* payloadTooLargeLimit(IMAGE_EDIT_MAX_BYTES)
      }
      const read = yield* Effect.result(readBounded(IMAGE_EDIT_MAX_BYTES))
      if (read._tag === "Success" && read.success.length > IMAGE_EDIT_MAX_BYTES) {
        return yield* payloadTooLargeLimit(IMAGE_EDIT_MAX_BYTES)
      }
      const contentType = request.headers["content-type"] ?? ""
      if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
        return yield* ApiError.badRequest("Expected multipart/form-data.", "content-type")
      }
      const parsed = read._tag === "Success" ? readMultipart(contentType, read.success) : undefined
      if (parsed === undefined || "error" in parsed) {
        return yield* ApiError.badRequest("Invalid multipart image edit request.")
      }
      const form = parsed.form
      const text = (name: string): string | undefined => {
        const v = form.get(name)?.[0]
        return v !== undefined && !v.isFile ? v.value : undefined
      }
      const present = (name: string) => (form.get(name)?.length ?? 0) > 0
      const bad = (msg: string, param: string) => ApiError.badRequest(msg, param)

      const prompt = (text("prompt") ?? "").trim()
      if (prompt === "" || prompt.length > 16_384) {
        return yield* bad("prompt is required and must not exceed 16384 characters.", "prompt")
      }
      if (prompt.toLowerCase().includes(EXTRA_ARGS_MARKER))
        return yield* bad("prompt must not contain sd_cpp_extra_args.", "prompt")
      let modelId = text("model") ?? ""
      if (modelId === "") modelId = activeImageModel(h)
      if (modelId === "") return yield* ApiError.notConfigured("Image")
      const spec = h.opts.catalog.byId(modelId)
      if (spec === undefined || spec.kind !== "image") return yield* ApiError.modelNotFound(modelId)
      if (!(yield* h.hasCapability(spec, "image-to-image"))) {
        return yield* bad(`Model '${modelId}' does not support image-to-image edits.`, "model")
      }
      const asFile = (p: FormPart): EditFile => ({ data: p.file, name: p.filename, ctype: p.ctype })
      const images: Array<EditFile> = []
      for (const name of ["image[]", "image"])
        for (const p of form.get(name) ?? []) if (p.isFile) images.push(asFile(p))
      let mask: EditFile | undefined
      const m = form.get("mask")?.[0]
      if (m !== undefined) {
        if (!m.isFile || m.file.length === 0) return yield* bad("mask must be a nonempty image file.", "mask")
        mask = asFile(m)
      }
      if (images.length < 1 || images.length > 4) {
        return yield* bad("Provide between 1 and 4 image files using image or image[].", "image")
      }
      const n = present("n") ? Number(text("n") ?? "") : 1
      if (n !== Math.trunc(n) || n < 1 || n > 10) return yield* bad("n must be an integer from 1 to 10.", "n")
      let size = text("size") ?? ""
      const wrongSize = size === "" ? undefined : sizeUnusable(modelId, spec, size)
      if (wrongSize !== undefined) return yield* wrongSize
      if (present("response_format")) {
        const v = text("response_format")
        if (v !== "url" && v !== "b64_json")
          return yield* bad("response_format must be url or b64_json.", "response_format")
      }
      // Tuning fields are checked like the JSON ones.
      const tuningObj: Obj = {}
      const negative = text("negative_prompt")
      if (negative !== undefined && negative.trim() !== "") tuningObj["negative_prompt"] = negative
      for (const k of ["seed", "steps", "cfg_scale", "strength", "lora_strength"]) {
        const v = text(k)
        if (v !== undefined && v.trim() !== "") tuningObj[k] = Number(v)
      }
      const c = new Checker()
      imageTuning(c, tuningObj, true)
      const first = c.issues[0]
      if (first !== undefined) {
        if (first.path === "strength") return yield* bad("strength must be between 0 and 1.", first.path)
        return yield* bad(`${first.path} is invalid: ${first.msg}.`, first.path)
      }
      const tuning = tuningFrom(tuningObj)
      const unusable = loraUnusable(spec, tuning.loraStrength)
      if (unusable !== undefined) return yield* unusable
      let outputFormat = "png"
      if (present("output_format")) {
        const v = text("output_format")
        if (v !== "png" && v !== "jpeg") return yield* bad("output_format must be png or jpeg.", "output_format")
        outputFormat = v
      }
      const files = mask === undefined ? images : [...images, mask]
      for (const [i, f] of files.entries()) {
        const param = mask !== undefined && i === files.length - 1 ? "mask" : "image"
        if (f.data.length === 0 || f.data.length > IMAGE_FILE_MAX_BYTES) {
          return yield* bad("Each image file must be between 1 byte and 8 MiB.", param)
        }
        const mime = imageMimeFromMagic(f.data)
        if (mime === "") return yield* bad("Images must be PNG or JPEG by file signature.", param)
        if (f.ctype !== "" && f.ctype !== mime)
          return yield* bad("Image content type does not match its file signature.", param)
        const d: ImageDims | undefined = mime === "image/png" ? validatePNG(f.data) : validateJPEG(f.data)
        if (
          d === undefined ||
          d.width < 1 ||
          d.height < 1 ||
          d.width > 2048 ||
          d.height > 2048 ||
          d.width * d.height > 4_194_304
        ) {
          return yield* bad("Images must have valid dimensions no larger than 2048x2048 (4.2 megapixels).", param)
        }
        // Without a size, the engine makes the edit as large as the first picture.
        if (i === 0 && size === "") size = fittedEditSize(spec, d.width, d.height) ?? ""
      }
      const lease = yield* acquireImage(h, scope, modelId)
      const upstream = new FormData()
      upstream.append(
        "prompt",
        promptWithTuning(prompt, tuning, imageLoraFor(spec, lease.target.dir, tuning.loraStrength))
      )
      upstream.append("n", String(n))
      upstream.append("output_format", outputFormat)
      if (size !== "") upstream.append("size", size)
      const part = (field: string, f: EditFile, fallback: string) =>
        upstream.append(
          field,
          new Blob([new Uint8Array(f.data)], { type: f.ctype || "application/octet-stream" }),
          f.name || fallback
        )
      for (const img of images) part("image[]", img, "image.png")
      if (mask !== undefined) part("mask", mask, "mask.png")
      const t = yield* imageTelemetry(h, lease, started)
      return yield* relay(
        h,
        scope,
        lease,
        "/v1/images/edits",
        upstream,
        {
          kind: "image",
          interrupted: () => lease.interrupted(),
          imageSeed: sdSeed(lease.target.backend.adapter, tuning.seed)
        },
        t
      )
    })
  )
