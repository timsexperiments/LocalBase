// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The /v1/videos contract (internal/gateway/infer/video_contract.go, TS video/gateway-contract.ts):
 * the create request, its qualification against the model's catalog profile, and the job
 * projection.
 */
import type { Spec } from "../../catalog/spec.ts"
import { failureError } from "../../video/failure.ts"
import type { Job } from "../../video/jobs.ts"
import { Checker, expected, has, isObj, number, type Obj, trimFloat } from "./validate.ts"
import { jsInt, MAX_BASE64_PNG_LENGTH, MAX_BASE64_WAV_LENGTH, num, validVideoInput } from "./videoInput.ts"

const videoStringAt = (c: Checker, obj: Obj, key: string, path: string, lo: number, hi: number, required: boolean) => {
  if (!has(obj, key)) {
    if (required) c.fail(path, expected("string", undefined, false))
    return
  }
  const v = obj[key]
  if (typeof v !== "string") return c.fail(path, expected("string", v, true))
  if (v.length < lo) c.fail(path, `Too small: expected string to have >=${lo} characters`)
  if (hi > 0 && v.length > hi) c.fail(path, `Too big: expected string to have <=${hi} characters`)
}

const videoString = (c: Checker, obj: Obj, key: string, lo: number, hi: number, required: boolean) =>
  videoStringAt(c, obj, key, key, lo, hi, required)

const positiveInt = (c: Checker, obj: Obj, key: string) => {
  if (!has(obj, key)) return c.fail(key, expected("number", undefined, false))
  const v = obj[key]
  const f = number(v)
  if (f === undefined) return c.fail(key, expected("number", v, true))
  if (Number.isNaN(f)) return c.fail(key, "Invalid input: expected number, received NaN")
  if (jsInt(v) === undefined) return c.fail(key, "Invalid input: expected int, received number")
  if (f <= 0) c.fail(key, "Too small: expected number to be >0")
}

const inlineMedia = (c: Checker, parent: Obj, path: string, key: string, format: string, maxLength: number) => {
  const v = parent[key]
  if (!isObj(v)) return c.fail(path, expected("object", v, has(parent, key)))
  if (v["format"] !== format) c.fail(path + ".format", `Invalid input: expected "${format}"`)
  videoStringAt(c, v, "data", path + ".data", 1, maxLength, true)
  c.strict(v, path, "format", "data")
}

/** input (videoConditioningInputSchema). */
const conditioning = (c: Checker, obj: Obj) => {
  const v = obj["input"]
  if (!isObj(v)) return c.fail("input", expected("object", v, has(obj, "input")))
  switch (v["kind"]) {
    case "text":
      return c.strict(v, "input", "kind")
    case "speech":
      inlineMedia(c, v, "input.portrait", "portrait", "png", MAX_BASE64_PNG_LENGTH)
      inlineMedia(c, v, "input.audio", "audio", "wav", MAX_BASE64_WAV_LENGTH)
      return c.strict(v, "input", "kind", "portrait", "audio")
    case "image":
      inlineMedia(c, v, "input.image", "image", "png", MAX_BASE64_PNG_LENGTH)
      return c.strict(v, "input", "kind", "image")
    default:
      c.fail("input.kind", "Invalid discriminator value. Expected 'text' | 'speech' | 'image'")
  }
}

/** validateVideoCreate checks a create request as videoCreateRequestSchema does, in its field order, then its refinement. */
export const validateVideoCreate = (v: unknown): Checker => {
  const c = new Checker()
  if (!isObj(v)) {
    c.fail("", expected("object", v, true))
    return c
  }
  videoString(c, v, "model", 1, 0, true)
  videoString(c, v, "prompt", 1, 16_384, true)
  videoString(c, v, "negative_prompt", 0, 16_384, false)
  for (const k of ["width", "height", "frames", "fps"]) positiveInt(c, v, k)
  conditioning(c, v)
  videoString(c, v, "input_reference", 0, 6_000_000, false)
  c.strict(v, "", "model", "prompt", "negative_prompt", "width", "height", "frames", "fps", "input", "input_reference")
  if (c.ok() && has(v, "input_reference")) {
    const input = v["input"]
    if (!isObj(input) || input["kind"] !== "text") {
      c.fail("input_reference", "input_reference can only be combined with input.kind=text.")
    }
  }
  return c
}

const PNG_PREFIX = "data:image/png;base64,"

/** canonicalDataURLPayload is the TS /^data:image\/png;base64,([A-Za-z0-9+/]+=*)$/ match. */
const canonicalDataURLPayload = (s: string): boolean => /^[A-Za-z0-9+/]+=*$/.test(s)

const imageReferenceData = (ref: string): string =>
  ref.startsWith(PNG_PREFIX) && canonicalDataURLPayload(ref.slice(PNG_PREFIX.length))
    ? ref.slice(PNG_PREFIX.length)
    : ref

/** qualifiedVideoInput maps a valid request to the native input when it matches the model's qualified profile exactly. */
export const qualifiedVideoInput = (req: Obj, spec: Spec | undefined): Obj | undefined => {
  if (spec === undefined || spec.kind !== "video" || spec.videoRuntime === undefined) return undefined
  const rt = spec.videoRuntime
  const q = rt.qualification
  if (
    num(req["width"]) !== q.maxWidth ||
    num(req["height"]) !== q.maxHeight ||
    num(req["frames"]) !== q.maxFrames ||
    num(req["fps"]) !== q.fps
  ) {
    return undefined
  }
  const input = isObj(req["input"]) ? req["input"] : undefined
  const kind = typeof input?.["kind"] === "string" ? input["kind"] : ""
  const hasRef = has(req, "input_reference")
  if (
    (hasRef && rt.mode !== "ti2v") ||
    (rt.mode === "t2v" && kind !== "text") ||
    (rt.mode === "s2v" && kind !== "speech") ||
    (rt.mode === "ti2v" && kind !== "text" && kind !== "image")
  ) {
    return undefined
  }
  const g = q.generation
  const candidate: Obj = {
    kind,
    prompt: req["prompt"],
    width: q.maxWidth,
    height: q.maxHeight,
    videoFrames: q.maxFrames,
    fps: q.fps,
    outputFormat: "avi",
    generation: {
      sampler: g.sampler,
      scheduler: g.scheduler,
      steps: g.steps,
      cfgScale: g.cfgScale,
      flowShift: g.flowShift
    }
  }
  if (g.seed !== undefined) candidate["seed"] = g.seed
  if (has(req, "negative_prompt")) candidate["negativePrompt"] = req["negative_prompt"]
  if (hasRef) {
    candidate["kind"] = "image"
    const ref = typeof req["input_reference"] === "string" ? req["input_reference"] : ""
    candidate["image"] = { format: "png", data: imageReferenceData(ref) }
  } else if (kind === "speech") {
    candidate["portrait"] = input?.["portrait"]
    candidate["audio"] = input?.["audio"]
  } else if (kind === "image") candidate["image"] = input?.["image"]
  return validVideoInput(candidate) ? candidate : undefined
}

/** videoProfileMismatchMessage names the accepted profile. */
export const videoProfileMismatchMessage = (req: Obj, spec: Spec | undefined): string => {
  if (spec === undefined || spec.kind !== "video" || spec.videoRuntime === undefined) {
    return "This model does not support video generation."
  }
  const q = spec.videoRuntime.qualification
  const mode = spec.videoRuntime.mode
  const input = isObj(req["input"]) ? req["input"] : undefined
  const kind = typeof input?.["kind"] === "string" ? input["kind"] : ""
  const inputKind = mode === "s2v" ? "speech" : "text"
  const wrongInput = mode === "ti2v" ? kind !== "text" && kind !== "image" : kind !== inputKind
  let got = `${trimFloat(num(req["width"]))}x${trimFloat(num(req["height"]))}`
  const ref = req["input_reference"]
  if (typeof ref === "string" && ref !== "") {
    const encoded = ref.startsWith(PNG_PREFIX) ? ref.slice(PNG_PREFIX.length) : ref
    const png = goStdBase64(encoded)
    if (png !== undefined && png.length >= 24) {
      const dv = new DataView(png.buffer, png.byteOffset, png.byteLength)
      got = `image ${dv.getUint32(16)}x${dv.getUint32(20)}`
    }
  }
  let msg = `This local video model accepts exactly ${q.maxWidth}x${q.maxHeight} (width x height), ${q.maxFrames} frames at ${q.fps} fps; got ${got}, ${trimFloat(num(req["frames"]))} frames at ${trimFloat(num(req["fps"]))} fps.`
  if (wrongInput) {
    msg +=
      mode === "ti2v"
        ? " It accepts text input or a PNG input_reference."
        : ` It also requires input.kind "${inputKind}".`
  }
  return msg
}

/** base64.StdEncoding.DecodeString: padded base64 (\r and \n skipped), else undefined. */
const goStdBase64 = (s: string): Uint8Array | undefined => {
  const t = s.replace(/[\r\n]/g, "")
  if (t.length % 4 !== 0 || !/^[A-Za-z0-9+/]*(?:={0,2})$/.test(t)) return undefined
  if (/=[^=]/.test(t)) return undefined
  return new Uint8Array(Buffer.from(t, "base64"))
}

/** projectVideoJob is the public job object (TS projectVideoJob). */
export const projectVideoJob = (j: Job): Obj => {
  const out: Obj = {
    object: "localbase.video.job",
    id: j.id,
    status: j.state,
    created_at: Math.floor(j.createdAt / 1000)
  }
  if (j.state === "queued" || j.state === "in_progress") return out
  out["completed_at"] = Math.floor((j.terminalAt ?? 0) / 1000)
  switch (j.state) {
    case "completed": {
      const a = j.artifact
      out["content_type"] = a?.mimeType ?? ""
      out["bytes"] = a?.bytes ?? 0
      out["fps"] = a?.fps ?? 0
      out["frames"] = a?.frames ?? 0
      break
    }
    case "failed":
      out["error"] = failureError(j.failure)
      break
    case "cancelled":
      out["cancellation_reason"] = j.reason
  }
  return out
}

/** videoJobStatus is how a finished job counts in usage (DESIGN §32.2). */
export const videoJobStatus = (state: string): number =>
  state === "completed" ? 200 : state === "cancelled" ? 499 : 500
