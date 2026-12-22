// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reading the small JSON records the lease and the root keep on disk (owner records, the root marker). */
import { Effect, Result, Schema, type SchemaAST } from "effect"
import { describeSchemaError } from "../shared/schema.ts"

/** A string field, "" when the record leaves it out. */
export const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")))

/** An integer field, 0 when the record leaves it out. */
export const integer = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)))

/** A decoder for a record on disk, whose failure says which field is wrong. */
export const recordDecoder = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  options?: SchemaAST.ParseOptions
) => {
  const decode = Schema.decodeUnknownResult(Schema.fromJsonString(schema), options)
  return (raw: string): Result.Result<S["Type"], string> => Result.mapError(decode(raw), describeSchemaError)
}
