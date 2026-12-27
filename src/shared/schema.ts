// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading and checking JSON records against a schema. */
import { Option, Result, Schema, SchemaGetter, SchemaIssue } from "effect"
import { isEmpty } from "./guards.ts"
import { JsonParseError, parse } from "./json.ts"

const format = SchemaIssue.makeFormatterStandardSchemaV1()

const reword = (message: string) =>
  message === "Expected no excess property"
    ? "unknown field"
    : message === "Missing key"
      ? "is required"
      : message.replace(/ \| (null|undefined)/g, "")

/** The first problem a schema found, as "field.path: what is wrong". */
export const describeSchemaError = (error: Schema.SchemaError): string => {
  const issue = format(error.issue).issues[0]
  if (issue === undefined) return error.message
  const path = (issue.path ?? []).map((p) => String(typeof p === "object" ? p.key : p)).join(".")
  return path === "" ? reword(issue.message) : `${path}: ${reword(issue.message)}`
}

const field = <S extends Schema.Constraint>(
  schema: S,
  absent: S["Encoded"],
  omit: (written: S["Encoded"]) => boolean
) =>
  Schema.optionalKey(Schema.NullOr(Schema.toEncoded(schema))).pipe(
    Schema.decodeTo(schema, {
      decode: SchemaGetter.transformOptional((read: Option.Option<S["Encoded"] | null>) =>
        Option.orElseSome(
          Option.filter(read, (v) => v !== null),
          () => absent
        )
      ),
      encode: SchemaGetter.transformOptional((written: Option.Option<S["Encoded"]>) =>
        Option.filter(written, (v) => !omit(v))
      )
    })
  )

/** A field read as `empty` when it is null or left out. */
export const orEmpty = <S extends Schema.Constraint>(schema: S, empty: S["Encoded"]) =>
  field(schema, empty, () => false)

/** {@link orEmpty} that is left out again when it is written empty. */
export const sparse = <S extends Schema.Constraint>(schema: S, empty: S["Encoded"]) => field(schema, empty, isEmpty)

/** A field that is undefined when it is null or left out. */
export const maybe = <S extends Schema.Constraint>(schema: S) =>
  field(Schema.UndefinedOr(schema), undefined, (v) => v === undefined)

export const text = orEmpty(Schema.String, "")
export const sparseText = sparse(Schema.String, "")
export const texts = orEmpty(Schema.Array(Schema.String), [])
/** {@link texts} for a record its owner changes in place. */
export const mutableTexts = orEmpty(Schema.mutable(Schema.Array(Schema.String)), [])
export const sparseTexts = sparse(Schema.Array(Schema.String), [])
export const flag = orEmpty(Schema.Boolean, false)
export const whole = orEmpty(Schema.Int, 0)

export interface ReadOptions {
  /** Whether a key the schema doesn't name is dropped (the default) or an error. */
  readonly unknownKeys?: "ignore" | "refuse"
  readonly maxDepth?: number
}

/** Checks a parsed value against the schema, or says what is wrong with it. */
export const valueReader = <A, I>(schema: Schema.Codec<A, I>, options: ReadOptions = {}) => {
  const decode = Schema.decodeUnknownResult(schema, {
    onExcessProperty: options.unknownKeys === "refuse" ? "error" : "ignore"
  })
  return (value: unknown): Result.Result<A, JsonParseError> =>
    Result.mapError(decode(value), (e) => new JsonParseError({ message: describeSchemaError(e) }))
}

/** Reads JSON text as the schema's value, or says what is wrong with it. */
export const jsonReader = <A, I>(schema: Schema.Codec<A, I>, options: ReadOptions = {}) => {
  const read = valueReader(schema, options)
  return (input: string | Uint8Array): Result.Result<A, JsonParseError> =>
    Result.flatMap(
      Result.mapError(
        parse(input, options.maxDepth),
        (e) => new JsonParseError({ message: `not valid JSON: ${e.message}` })
      ),
      read
    )
}
