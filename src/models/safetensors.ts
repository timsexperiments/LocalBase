// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The JSON header of a safetensors file, bounded and checked against the file it describes. */
import { Data, Result, Schema } from "effect"
import { fstatSync } from "node:fs"
import { readAt, withFile } from "../shared/readAt.ts"
import { jsonReader, valueReader } from "../shared/schema.ts"

/** Over forty times the largest header of any model in the catalog. */
export const MAX_SAFETENSORS_HEADER = 16 * 2 ** 20
const LENGTH_BYTES = 8
const OPEN_BRACE = 0x7b

/** A header that contradicts itself or its file. */
export class SafetensorsError extends Data.TaggedError("SafetensorsError")<{ readonly message: string }> {}

const readHeader = jsonReader(Schema.Record(Schema.String, Schema.Unknown))
const Tensors = Schema.Record(
  Schema.String,
  Schema.Struct({
    dtype: Schema.NonEmptyString,
    shape: Schema.Array(Schema.Int),
    data_offsets: Schema.Tuple([Schema.Int, Schema.Int])
  })
)
export type Tensors = typeof Tensors.Type
const readTensors = valueReader(Tensors)

const layoutProblem = (tensors: Tensors, dataBytes: number): string | undefined => {
  const ranges = Object.values(tensors)
    .map((t) => t.data_offsets)
    .filter(([begin, end]) => begin !== end)
    .sort(([a], [b]) => a - b)
  let previousEnd = 0
  for (const [begin, end] of ranges) {
    if (begin < 0 || end < begin || end > dataBytes) return "the safetensors header places a tensor outside the file"
    if (begin < previousEnd) return "the safetensors header places tensors over each other"
    previousEnd = end
  }
  return undefined
}

const readTensorsFrom = (fd: number): Tensors | SafetensorsError | undefined => {
  const size = fstatSync(fd).size
  const prefix = readAt(fd, LENGTH_BYTES + 1, 0)
  if (prefix.length <= LENGTH_BYTES || prefix[LENGTH_BYTES] !== OPEN_BRACE) return undefined
  const length = Buffer.from(prefix).readBigUInt64LE(0)
  if (length < 2n || length > BigInt(size - LENGTH_BYTES)) return undefined
  if (length > BigInt(MAX_SAFETENSORS_HEADER))
    return new SafetensorsError({ message: "its safetensors header is larger than any real model's" })
  const headerBytes = Number(length)
  const header = readHeader(readAt(fd, headerBytes, LENGTH_BYTES))
  if (Result.isFailure(header)) return undefined
  const { __metadata__: _, ...entries } = header.success
  const tensors = readTensors(entries)
  if (Result.isFailure(tensors)) return undefined
  const problem = layoutProblem(tensors.success, size - LENGTH_BYTES - headerBytes)
  return problem === undefined ? tensors.success : new SafetensorsError({ message: problem })
}

/** The tensors a file lists by name, undefined when it isn't safetensors or can't be read. */
export const readSafetensorsSync = (path: string): Tensors | SafetensorsError | undefined =>
  withFile(path, undefined, readTensorsFrom)
