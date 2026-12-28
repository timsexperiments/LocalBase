// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What the Hub says about a repository and in search results, decoded from its JSON. */
import { Effect, Result, Schema } from "effect"
import { describeSchemaError } from "../shared/schema.ts"
import { license, type Likely, likelyKind } from "./classify.ts"
import { SHA256_RE, SHA_RE, type Sibling } from "./reference.ts"

/** The fields LocalBase reads. Absent strings are "". */
export interface ModelInfo {
  readonly id: string
  readonly sha: string
  readonly pipelineTag: string
  readonly tags: ReadonlyArray<string>
  readonly library: string
  readonly gated: boolean
  /** The card's license: a string or a list of strings, undefined when absent. */
  readonly cardLicense: unknown
  readonly cardData: Readonly<Record<string, unknown>> | undefined
  readonly gguf: {
    readonly architecture: string
    readonly contextLength: number
    readonly chatTemplate: string
    readonly poolingType: number | undefined
    /** The parameters of the file the Hub describes, 0 when unknown. */
    readonly parameters: number
    /** Its size, 0 when unknown. */
    readonly fileSize: number
  }
  readonly siblings: ReadonlyArray<Sibling>
  /** Set by LocalBase: eps or v, from the diffusers scheduler config ("" when unknown). */
  readonly schedulerPrediction: string
}

/** One search result (likes and sha only when known). */
export interface Hit {
  readonly repo: string
  readonly downloads: number
  readonly likes?: number
  readonly license: string | null
  readonly pipelineTag: string | null
  readonly libraryName: string | null
  readonly gated: boolean
  readonly sha?: string
  /** When the repository last changed (ISO 8601), only in results sorted by that. */
  readonly updatedAt?: string
  readonly likely: Likely
}

const defaulted = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)))
const text = defaulted(Schema.String, "")
const texts = defaulted(Schema.Array(Schema.String), [])
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const positive = Schema.Int.check(Schema.isGreaterThan(0))
/** false, "auto" or "manual". */
const gated = defaulted(Schema.Union([Schema.Boolean, Schema.String]), false)
const isGated = (value: boolean | string): boolean => value !== false && value !== "false"

const SiblingRecord = Schema.Struct({
  rfilename: Schema.NonEmptyString,
  size: Schema.optionalKey(natural),
  lfs: Schema.optionalKey(Schema.Struct({ sha256: Schema.String.check(Schema.isPattern(SHA256_RE)), size: positive }))
})

const InfoRecord = Schema.Struct({
  id: Schema.NonEmptyString,
  sha: Schema.String.check(Schema.isPattern(SHA_RE)),
  pipeline_tag: text,
  library_name: text,
  tags: texts,
  gated,
  cardData: Schema.optionalKey(
    Schema.StructWithRest(
      Schema.Struct({
        license: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]))
      }),
      [Schema.Record(Schema.String, Schema.Unknown)]
    )
  ),
  gguf: defaulted(
    Schema.Struct({
      architecture: text,
      context_length: Schema.optionalKey(positive),
      chat_template: text,
      // Hints only: an odd value is ignored.
      pooling_type: Schema.optionalKey(Schema.Unknown),
      total: Schema.optionalKey(Schema.Unknown),
      totalFileSize: Schema.optionalKey(Schema.Unknown)
    }),
    {}
  ),
  siblings: defaulted(Schema.Array(SiblingRecord), [])
})

const HitRecord = Schema.Struct({
  id: Schema.NonEmptyString,
  downloads: defaulted(natural, 0),
  likes: Schema.optionalKey(natural),
  pipeline_tag: text,
  library_name: text,
  sha: text,
  lastModified: text,
  tags: texts,
  gated
})

const integerOr = <A>(value: unknown, other: A): number | A =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : other

const decodeInfo = Schema.decodeUnknownResult(InfoRecord)
const decodeHits = Schema.decodeUnknownResult(Schema.NullOr(Schema.Array(HitRecord)))

/** A repository's information, or what is wrong with the Hub's answer. */
export const parseModelInfo = (raw: unknown): Result.Result<ModelInfo, string> => {
  const decoded = decodeInfo(raw)
  if (Result.isFailure(decoded)) return Result.fail(describeSchemaError(decoded.failure))
  const info = decoded.success
  return Result.succeed({
    id: info.id,
    sha: info.sha,
    pipelineTag: info.pipeline_tag,
    tags: info.tags,
    library: info.library_name,
    gated: isGated(info.gated),
    cardLicense: info.cardData?.license,
    cardData: info.cardData,
    gguf: {
      architecture: info.gguf.architecture,
      contextLength: info.gguf.context_length ?? 0,
      chatTemplate: info.gguf.chat_template,
      poolingType: integerOr(info.gguf.pooling_type, undefined),
      parameters: integerOr(info.gguf.total, 0),
      fileSize: integerOr(info.gguf.totalFileSize, 0)
    },
    siblings: info.siblings.map(({ rfilename, lfs }) => (lfs === undefined ? { rfilename } : { rfilename, lfs })),
    schedulerPrediction: ""
  })
}

/** The hits of a search page, or what is wrong with it. */
export const parseHits = (raw: unknown): Result.Result<Array<Hit>, string> => {
  const decoded = decodeHits(raw)
  if (Result.isFailure(decoded)) return Result.fail(describeSchemaError(decoded.failure))
  return Result.succeed(
    (decoded.success ?? []).map((m) => ({
      repo: m.id,
      downloads: m.downloads,
      ...(m.likes !== undefined ? { likes: m.likes } : {}),
      license: license(m.tags, undefined) || null,
      pipelineTag: m.pipeline_tag || null,
      libraryName: m.library_name || null,
      gated: isGated(m.gated),
      ...(SHA_RE.test(m.sha) ? { sha: m.sha.toLowerCase() } : {}),
      ...(Number.isNaN(Date.parse(m.lastModified)) ? {} : { updatedAt: new Date(m.lastModified).toISOString() }),
      likely: likelyKind(m.pipeline_tag, m.tags, m.id, m.library_name)
    }))
  )
}
