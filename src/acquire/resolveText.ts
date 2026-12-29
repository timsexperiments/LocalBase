// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The pure parts of resolving a source: names, roles, paths and escapes. */
import { posix } from "node:path"
import { ROLE_CONFIG, ROLE_PROJECTOR, ROLE_TOKENIZER, ROLE_VAE, ROLE_WEIGHTS } from "../models/model.ts"
import { parse as parseURL } from "../obs/url.ts"

export const HF_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
/** A numbered shard file name; `.` matches anything but a newline. */
export const SHARD_RE = /^([^\n]*)-(\d{5})-of-(\d{5})\.gguf$/
export const SHA256_RE = /^[0-9a-f]{64}$/
const FILENAME_CLEAN = /[^A-Za-z0-9._-]+/g

/**
 * Never fetched: repository code, pickled weights, which execute code when loaded by some tools, and what
 * Windows runs when it is opened. It isn't a list of what is allowed, because weights come under any name:
 * ONNX tensors kept outside their graph often have no extension at all.
 */
const REFUSED_EXT = [
  ".py",
  ".pyc",
  ".pkl",
  ".pickle",
  ".pt",
  ".pth",
  ".ckpt",
  ".sh",
  ".exe",
  ".so",
  ".dylib",
  ".dll",
  ".ipynb",
  ...[".com", ".scr", ".pif", ".cpl", ".msi", ".msp", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse"],
  ...[".wsf", ".wsh", ".hta", ".lnk", ".url", ".reg", ".jar"]
]

/** The suffix from the final dot of the last element, or "". */
export const ext = (name: string): string => {
  for (let i = name.length - 1; i >= 0 && name[i] !== "/"; i--) if (name[i] === ".") return name.slice(i)
  return ""
}

/** Whether a name is code or a pickle. */
export const refused = (name: string): boolean => REFUSED_EXT.includes(lowerCase(ext(name)))

/** Replaces every run of characters a file name shouldn't hold. */
export const cleanFilename = (s: string, by: string): string => s.replace(FILENAME_CLEAN, by)

/**
 * Each code point in its simple lowercase mapping. JavaScript's toLowerCase uses the full mapping, which
 * turns U+0130 (İ) into two code points; one at a time, sigma stays σ.
 */
export const lowerCase = (s: string): string => {
  let out = ""
  for (const c of s) {
    const l = c.toLowerCase()
    out += c === "\u0130" ? "i" : [...l].length === 1 ? l : c
  }
  return out
}

/** A model id from a file or repository name. */
export const deriveId = (raw: string): string => {
  let s = lowerCase(raw)
  if (s.endsWith(".gguf")) s = s.slice(0, -5)
  s = s.replace(FILENAME_CLEAN, "-").replace(/^[-._]+|[-._]+$/g, "")
  return s.length > 100 ? s.slice(0, 100) : s
}

export const base = (p: string): string => {
  if (p === "") return "."
  const trimmed = p.replace(/\/+$/, "")
  if (trimmed === "") return "/"
  return trimmed.slice(trimmed.lastIndexOf("/") + 1)
}

export const stem = (name: string): string => {
  const e = ext(name)
  return e === "" ? name : name.slice(0, -e.length)
}

/** What a file in a repository is for, by its name. */
export const roleFor = (name: string): string => {
  const b = lowerCase(base(name))
  if (b.includes("mmproj")) return ROLE_PROJECTOR
  if (b.startsWith("tokenizer") || b === "vocab.json" || b === "merges.txt" || b === "spiece.model")
    return ROLE_TOKENIZER
  if (b.endsWith(".json")) return ROLE_CONFIG
  if (b.includes("vae")) return ROLE_VAE
  return ROLE_WEIGHTS
}

/** The repository, file and revision of a Hugging Face URL (blob or resolve links). */
export const parseHfUrl = (raw: string): { readonly repo: string; readonly file: string; readonly rev: string } => {
  const u = parseURL(raw)
  const none = { repo: "", file: "", rev: "" }
  if (u === undefined) return none
  const parts = u.path.replace(/^\/+|\/+$/g, "").split("/")
  if (parts.length < 2) return none
  const repo = `${parts[0]}/${parts[1]}`
  if (parts.length >= 5 && (parts[2] === "blob" || parts[2] === "resolve")) {
    return { repo, file: parts.slice(4).join("/"), rev: parts[3] ?? "" }
  }
  return { repo, file: "", rev: "" }
}

/** Escapes everything but unreserved characters and `$&+,:;=@`. */
export const pathEscape = (s: string): string => {
  let out = ""
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b)
    if (/[A-Za-z0-9\-_.~$&+,:;=@]/.test(c)) out += c
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0")
  }
  return out
}

/** A repository path with each segment escaped. */
export const escapePath = (p: string): string => p.split("/").map(pathEscape).join("/")

/** Joins a directory and a name, without a leading "./". */
export const joinRepoPath = (dir: string, name: string): string => {
  const joined = posix.join(dir, name)
  return joined.startsWith("./") ? joined.slice(2) : joined
}

/** The name of shard i of n in a split set. */
export const shardName = (prefix: string, i: number, n: number): string =>
  `${prefix}-${String(i).padStart(5, "0")}-of-${String(n).padStart(5, "0")}.gguf`

/** White space: JavaScript's \s with U+0085 and without U+FEFF. */
const LEADING_SPACE = /^(?:(?!﻿)[\s\u0085])+/
const TRAILING_SPACE = /(?:(?!﻿)[\s\u0085])+$/
const trimLeft = (s: string): string => s.replace(LEADING_SPACE, "")

/** A MIME token: printable ASCII but space, DEL and the tspecials. */
const TOKEN = /^[^\x00-\x20\x7f-￿()<>@,;:\\"/[\]?=]+/
const TSPECIALS = '()<>@,;:\\"/[]?='

const consumeToken = (v: string): [string, string] => {
  const m = TOKEN.exec(v)
  return m === null ? ["", v] : [m[0], v.slice(m[0].length)]
}

/** A token or a quoted string (a backslash escapes only a tspecial, as MSIE needs). */
const consumeValue = (v: string): [string, string] => {
  if (v === "") return ["", v]
  if (v[0] !== '"') return consumeToken(v)
  let out = ""
  for (let i = 1; i < v.length; i++) {
    const r = v[i] ?? ""
    if (r === '"') return [out, v.slice(i + 1)]
    if (r === "\\" && i + 1 < v.length && TSPECIALS.includes(v[i + 1] ?? "")) {
      out += v[i + 1]
      i++
      continue
    }
    if (r === "\r" || r === "\n") return ["", v]
    out += r
  }
  return ["", v]
}

/** A lowercased key and its value, or an empty key when none parses. */
const consumeMediaParam = (v: string): [string, string, string] => {
  let rest = trimLeft(v)
  if (!rest.startsWith(";")) return ["", "", v]
  rest = trimLeft(rest.slice(1))
  let param: string
  ;[param, rest] = consumeToken(rest)
  param = param.toLowerCase()
  if (param === "") return ["", "", v]
  rest = trimLeft(rest)
  if (!rest.startsWith("=")) return ["", "", v]
  rest = trimLeft(rest.slice(1))
  const [value, rest2] = consumeValue(rest)
  if (value === "" && rest2 === rest) return ["", "", v]
  return [param, value, rest2]
}

/** The bytes, or undefined for a bad escape. */
const percentHexUnescape = (s: string): string | undefined => {
  if (/%(?![0-9A-Fa-f]{2})/.test(s)) return undefined
  const bytes: Array<number> = []
  const enc = new TextEncoder()
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? ""
    if (c === "%") {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16))
      i += 2
    } else bytes.push(...enc.encode(c))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/** Decodes charset'language'percent-encoded text, us-ascii or utf-8 only. */
const decode2231Enc = (v: string): string | undefined => {
  const first = v.indexOf("'")
  const second = first < 0 ? -1 : v.indexOf("'", first + 1)
  if (second < 0) return undefined
  const charset = v.slice(0, first).toLowerCase()
  if (charset !== "us-ascii" && charset !== "utf-8") return undefined
  return percentHexUnescape(v.slice(second + 1))
}

/**
 * The parameters of a media type or disposition (RFC 2231 continuations and charsets stitched in, so
 * `filename*` overrides `filename`), or undefined when it is malformed.
 */
export const mediaTypeParams = (header: string): Record<string, string> | undefined => {
  const semi = header.indexOf(";")
  const baseType = semi < 0 ? header : header.slice(0, semi)
  const mediatype = trimLeft(lowerCase(baseType)).replace(TRAILING_SPACE, "")
  const [typ, after] = consumeToken(mediatype)
  if (typ === "") return undefined
  if (after !== "") {
    if (!after.startsWith("/")) return undefined
    const [sub, end] = consumeToken(after.slice(1))
    if (sub === "" || end !== "") return undefined
  }
  const params = new Map<string, string>()
  const continuation = new Map<string, Map<string, string>>()
  let v = header.slice(baseType.length)
  while (v.length > 0) {
    v = trimLeft(v)
    if (v === "") break
    const [key, value, rest] = consumeMediaParam(v)
    if (key === "") {
      if (rest.replace(LEADING_SPACE, "").replace(TRAILING_SPACE, "") === ";") break // a trailing semicolon
      return undefined
    }
    let pmap = params
    const star = key.indexOf("*")
    if (star >= 0) {
      const baseName = key.slice(0, star)
      pmap = continuation.get(baseName) ?? new Map<string, string>()
      continuation.set(baseName, pmap)
    }
    const had = pmap.get(key)
    if (had !== undefined && had !== value) return undefined // duplicates are allowed only when equal
    pmap.set(key, value)
    v = rest
  }
  for (const [key, pieces] of continuation) {
    const single = pieces.get(key + "*")
    if (single !== undefined) {
      const dec = decode2231Enc(single)
      if (dec !== undefined) params.set(key, dec)
      continue
    }
    let buf = ""
    let valid = false
    for (let n = 0; ; n++) {
      const simple = pieces.get(`${key}*${n}`)
      if (simple !== undefined) {
        valid = true
        buf += simple
        continue
      }
      const encoded = pieces.get(`${key}*${n}*`)
      if (encoded === undefined) break
      valid = true
      buf += (n === 0 ? decode2231Enc(encoded) : percentHexUnescape(encoded)) ?? ""
    }
    if (valid) params.set(key, buf)
  }
  return Object.fromEntries(params)
}

/** The filename a Content-Disposition names, or "" when it names none or doesn't parse. */
export const dispositionFilename = (header: string): string => mediaTypeParams(header)?.["filename"] ?? ""
