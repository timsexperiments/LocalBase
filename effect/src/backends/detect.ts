// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The detector (internal/backends/detect.go): rates one model variant against one backend on this
 * host, with a stable code and a sentence for every reason. A rating of likely or better only ever
 * comes from facts with evidence, never from a file name.
 */
import * as J from "../models/gojson.ts"
import {
  known,
  required,
  SOURCE_DECLARED,
  SOURCE_INSPECT,
  SOURCE_PINNED,
  SOURCE_VERIFIED,
  type Model,
  type Variant
} from "../models/model.ts"
import { automatic, automaticFor, startable, supports, type Definition } from "./definition.ts"
import { has, installOf, INSTALLABLE, lookup, MISSING, type Host } from "./host.ts"

/** Ratings, best first. */
export const SUPPORTED = "supported" // qualified evidence: this backend runs this variant
export const LIKELY = "likely" // documented or structurally matching, not qualified here
export const UNKNOWN = "unknown" // not enough metadata to say
export const INCOMPATIBLE = "incompatible" // a concrete known mismatch

const RATING_RANK: Readonly<Record<string, number>> = { [SUPPORTED]: 3, [LIKELY]: 2, [UNKNOWN]: 1, [INCOMPATIBLE]: 0 }

/** A rating's rank, higher is better (Go's map zero value, 0, for anything else). */
export const ratingRank = (r: string): number => lookup(RATING_RANK, r) ?? 0

/** The ratings automatic selection may choose. */
export const plausible = (r: string): boolean => r === SUPPORTED || r === LIKELY

/** One finding: a stable machine code for the API and a sentence for people. */
export interface Reason {
  readonly code: string
  readonly message: string
}

/** One variant rated against one backend on this host. */
export interface Finding {
  readonly backendId: string
  readonly variantId: string
  readonly rating: string
  /** why this rating */
  readonly reasons: ReadonlyArray<Reason>
  /** shown with the option; never used to hide it */
  readonly warnings: ReadonlyArray<Reason>
  /**
   * Required tasks or capabilities this backend does not declare. Automatic selection never picks a
   * finding that drops one.
   */
  readonly drops: ReadonlyArray<string>
  /** The backend's install state on this device. */
  readonly install: string
  /** Required files of the variant that are not present. */
  readonly missing: ReadonlyArray<string>
}

export const reasonCodec: J.Codec<Reason> = J.struct<Reason>("Reason", "backends.Reason", {
  code: J.field(J.string),
  message: J.field(J.string)
})

/** encoding/json of a Finding. */
export const findingCodec: J.Codec<Finding> = J.struct<Finding>("Finding", "backends.Finding", {
  backendId: J.field(J.string),
  variantId: J.field(J.string),
  rating: J.field(J.string),
  reasons: J.field(J.slice(reasonCodec)),
  warnings: J.field(J.slice(reasonCodec)),
  drops: J.field(J.slice(J.string), true),
  install: J.field(J.string),
  missing: J.field(J.slice(J.string), true)
})

/** Reason codes. */
export const CODE_QUALIFIED_CATALOG = "qualified-by-catalog"
export const CODE_ARCH_QUALIFIED = "architecture-qualified"
export const CODE_ARCH_DOCUMENTED = "architecture-documented-upstream"
export const CODE_ARCH_UNLISTED = "architecture-not-in-definition"
export const CODE_ARCH_UNKNOWN = "architecture-unknown"
export const CODE_ARCH_CONFLICT = "architecture-conflicting-metadata"
export const CODE_ARCH_UNSUPPORTED = "architecture-unsupported"
export const CODE_ARCH_WEAK_EVIDENCE = "architecture-evidence-insufficient"
export const CODE_TASK_UNKNOWN = "task-unknown"
export const CODE_TASK_UNSUPPORTED = "task-unsupported"
export const CODE_NO_RUNNER = "no-runner"
export const CODE_CAPABILITY_MISSING = "capability-not-declared"
export const CODE_NO_PLATFORM_BUILD = "no-build-for-platform"
export const CODE_NO_ACCELERATOR = "accelerator-not-present"
export const CODE_FORMAT_UNKNOWN = "format-unknown"
export const CODE_FORMAT_UNSUPPORTED = "format-unsupported"
export const CODE_PRECISION = "precision-unsupported"
export const CODE_COMPANION_MISSING = "companion-file-missing"
export const CODE_VERSION_TOO_OLD = "backend-version-too-old"
export const CODE_INSTALLS_ON_FIRST_USE = "installs-on-first-use"
export const CODE_NOT_INSTALLED = "not-installed"
export const CODE_NO_MANAGED_PACKAGE = "no-managed-package"
export const CODE_FILES_MISSING = "files-not-downloaded"
export const CODE_MANUAL_ONLY = "not-chosen-automatically"

/** Where a fact may come from to count for a rating: never a file name or extension. */
const EVIDENCE: ReadonlyArray<string> = [SOURCE_PINNED, SOURCE_DECLARED, SOURCE_INSPECT, SOURCE_VERIFIED]

const reason = (code: string, message: string): Reason => ({ code, message })

/**
 * Rates variant v of model m against backend d on host h. missing lists the variant's required
 * files that are not present (from inspectVariant, or Go's nil as {@link J.NIL}); downloading is a
 * separate concern, so missing files only add a warning.
 */
export const assess = (
  m: Model,
  v: Variant,
  d: Definition,
  h: Host,
  missing: ReadonlyArray<string> = J.NIL
): Finding => {
  const install = installOf(h, d.id)
  if (!startable(d.adapter)) {
    return {
      backendId: d.id,
      variantId: v.id,
      rating: INCOMPATIBLE,
      reasons: [reason(CODE_NO_RUNNER, `This version of LocalBase cannot start ${d.name} yet.`)],
      warnings: [],
      drops: J.NIL,
      install,
      missing
    }
  }
  const warnings: Array<Reason> = []
  const incompatible: Array<Reason> = []
  const unknown: Array<Reason> = []
  const likely: Array<Reason> = []
  let supportedBy: Reason | undefined
  const warn = (code: string, message: string) => warnings.push(reason(code, message))

  // Tasks and capabilities the model needs.
  const drops = required(m).filter((need) => !supports(d, need))
  const taskOK = m.tasks.some((t) => d.tasks.includes(t))
  if (m.tasks.length === 0) unknown.push(reason(CODE_TASK_UNKNOWN, "It is not known yet what this model does."))
  else if (!taskOK) {
    incompatible.push(reason(CODE_TASK_UNSUPPORTED, `This backend does not run ${m.tasks.join(" or ")} models.`))
  } else if (drops.length > 0) {
    warn(
      CODE_CAPABILITY_MISSING,
      `This backend does not declare ${drops.join(", ")}, so those features would not work.`
    )
  }

  // Platform and hardware.
  let platformOK = false
  let accelOK = false
  const needAcc: Array<string> = []
  for (const p of d.platforms) {
    if ((p.os === h.os || p.os === "*") && (p.arch === h.arch || p.arch === "*")) {
      platformOK = true
      if (has(h, p.accelerator)) accelOK = true
      else needAcc.push(p.accelerator)
    }
  }
  if (!platformOK) {
    incompatible.push(reason(CODE_NO_PLATFORM_BUILD, `There is no build of this backend for ${h.os}/${h.arch}.`))
  } else if (!accelOK) {
    incompatible.push(
      reason(CODE_NO_ACCELERATOR, `This build needs ${needAcc.join(" or ")}, which this device does not have.`)
    )
  }

  // Format: a fact from the file or a pinned record, never the name.
  if (!known(v.format) || !EVIDENCE.includes(v.format.source)) {
    unknown.push(reason(CODE_FORMAT_UNKNOWN, "The file format is not known yet."))
  } else if (!d.formats.includes(v.format.value)) {
    incompatible.push(
      reason(
        CODE_FORMAT_UNSUPPORTED,
        `This backend reads ${d.formats.join(" or ")} files, and this model is ${v.format.value}.`
      )
    )
  }

  // Architecture.
  const arch = v.architecture
  if (v.qualifiedOn.includes(d.id)) {
    supportedBy = reason(CODE_QUALIFIED_CATALOG, "The built-in catalog qualified this model with this backend.")
  } else if (arch.conflict !== "") {
    unknown.push(
      reason(CODE_ARCH_CONFLICT, `The model's metadata disagrees about its architecture (${arch.conflict}).`)
    )
  } else if (!known(arch)) {
    unknown.push(reason(CODE_ARCH_UNKNOWN, "The model's architecture is not known yet."))
  } else if (!EVIDENCE.includes(arch.source)) {
    unknown.push(
      reason(CODE_ARCH_WEAK_EVIDENCE, `The architecture ${arch.value} is not backed by the file or a pinned record.`)
    )
  } else if (d.architectures.unsupported.includes(arch.value)) {
    incompatible.push(reason(CODE_ARCH_UNSUPPORTED, `This backend does not support the ${arch.value} architecture.`))
  } else if (d.architectures.supported.includes(arch.value)) {
    supportedBy = reason(CODE_ARCH_QUALIFIED, `The ${arch.value} architecture was qualified with this backend.`)
  } else if (d.architectures.likely.includes(arch.value)) {
    likely.push(
      reason(
        CODE_ARCH_DOCUMENTED,
        `The ${arch.value} architecture is documented to work with this backend, but was not qualified here.`
      )
    )
  } else {
    unknown.push(
      reason(CODE_ARCH_UNLISTED, `This backend's definition does not mention the ${arch.value} architecture.`)
    )
  }

  // Precision, when the backend restricts it.
  if (d.precisions.length > 0 && known(v.precision) && !d.precisions.includes(v.precision.value)) {
    incompatible.push(reason(CODE_PRECISION, `This backend does not read ${v.precision.value} weights.`))
  }

  // Companion files the backend needs for the model's tasks and capabilities.
  for (const need of required(m)) {
    for (const role of lookup(d.companions, need) ?? []) {
      if (!v.artifacts.some((a) => a.role === role)) {
        incompatible.push(
          reason(
            CODE_COMPANION_MISSING,
            `For ${need} this backend needs a ${role} file, which this variant does not have.`
          )
        )
      }
    }
  }

  // Runtime version constraint of the variant.
  const minV = lookup(v.minBackendVersion, d.id)
  if (minV !== undefined && d.version !== "" && compareVersions(d.version, minV) < 0) {
    incompatible.push(
      reason(CODE_VERSION_TOO_OLD, `This variant needs backend version ${minV} or newer; this backend is ${d.version}.`)
    )
  }

  let rating: string
  let reasons: ReadonlyArray<Reason>
  if (incompatible.length > 0) [rating, reasons] = [INCOMPATIBLE, incompatible]
  else if (unknown.length > 0 && supportedBy === undefined) [rating, reasons] = [UNKNOWN, unknown]
  else if (supportedBy !== undefined) [rating, reasons] = [SUPPORTED, [supportedBy, ...likely]]
  else [rating, reasons] = [LIKELY, likely.length > 0 ? likely : J.NIL]

  switch (install) {
    case INSTALLABLE:
      warn(CODE_INSTALLS_ON_FIRST_USE, "LocalBase installs this backend the first time it is used.")
      break
    case MISSING:
      if (lookup(h.unpackaged, d.id) === true) {
        warn(CODE_NO_MANAGED_PACKAGE, "Not installed: LocalBase has no package of this backend for this device yet.")
      } else warn(CODE_NOT_INSTALLED, "Not installed on this device.")
      break
  }
  if (!automatic(d)) {
    warn(CODE_MANUAL_ONLY, "LocalBase never picks this backend automatically; you can still choose it.")
  } else if (lookup(h.unpinned, d.id) === true) {
    warn(
      CODE_MANUAL_ONLY,
      "LocalBase picks this backend automatically only where it installs a pinned package, and it has none for this device; you can still choose it."
    )
  } else if (!automaticFor(d, m)) {
    warn(
      CODE_MANUAL_ONLY,
      `LocalBase picks this backend automatically only for ${d.automaticTasks.join(", ")}, which it has qualified; you can still choose it.`
    )
  }
  if (missing.length > 0) warn(CODE_FILES_MISSING, `These files are not downloaded yet: ${missing.join(", ")}.`)
  return {
    backendId: d.id,
    variantId: v.id,
    rating,
    reasons,
    warnings,
    drops: drops.length > 0 ? drops : J.NIL,
    install,
    missing
  }
}

/**
 * Go's int, which wraps on overflow: a version part is accumulated as n*10+digit in 64 bits.
 */
const wrap64 = (n: bigint): bigint => BigInt.asIntN(64, n)

const versionParts = (s: string): Array<bigint> => {
  const out: Array<bigint> = []
  let n = 0n
  let inNumber = false
  for (const c of s) {
    if (c >= "0" && c <= "9") {
      n = wrap64(n * 10n + BigInt(c.charCodeAt(0) - 48))
      inNumber = true
      continue
    }
    if (inNumber) {
      out.push(n)
      n = 0n
      inNumber = false
    }
  }
  if (inNumber) out.push(n)
  return out
}

/**
 * Compares release tags such as b11671 or v1.2.3 by their numbers: negative, zero or positive as a
 * is older than, the same as or newer than b.
 */
export const compareVersions = (a: string, b: string): number => {
  const pa = versionParts(a)
  const pb = versionParts(b)
  for (let i = 0; i < pa.length || i < pb.length; i++) {
    const x = pa[i] ?? 0n
    const y = pb[i] ?? 0n
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** The people-facing sentences of reasons. */
export const messages = (rs: ReadonlyArray<Reason>): Array<string> => rs.map((r) => r.message)
