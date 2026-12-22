// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** PNG and WAV files made to order, sound unless asked not to be. */
import { crc32, deflateSync } from "node:zlib"

const pngChunk = (type: string, data: Uint8Array) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const chunk = Buffer.alloc(body.length + 8)
  chunk.writeUInt32BE(data.length)
  body.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(body), body.length + 4)
  return chunk
}

export interface PNGOptions {
  readonly text?: ReadonlyArray<readonly [key: string, value: string]>
  /** Rows of pixels in the file, whatever its header says. */
  readonly rows?: number
  readonly after?: Uint8Array
}

/** A blank 8-bit RGB PNG. */
export const png = (width: number, height: number, { text = [], rows = height, after }: PNGOptions = {}) => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 2], 8)
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk("IHDR", header),
      ...text.map(([key, value]) => pngChunk("tEXt", Buffer.from(`${key}\x00${value}`, "latin1"))),
      pngChunk("IDAT", deflateSync(new Uint8Array((width * 3 + 1) * rows))),
      pngChunk("IEND", new Uint8Array(0)),
      after ?? new Uint8Array(0)
    ])
  )
}

/** A mono PCM16 WAV; without data it has no such chunk. */
export const wav = (o: {
  readonly rate: number
  readonly data?: Uint8Array
  readonly before?: readonly [id: string, data: Uint8Array]
}) => {
  const chunk = (id: string, data: Uint8Array) => {
    const head = Buffer.alloc(8)
    head.write(id, "latin1")
    head.writeUInt32LE(data.length, 4)
    return Buffer.concat([head, data, new Uint8Array(data.length % 2)])
  }
  const format = Buffer.alloc(16)
  format.writeUInt16LE(1)
  format.writeUInt16LE(1, 2)
  format.writeUInt32LE(o.rate, 4)
  format.writeUInt32LE(o.rate * 2, 8)
  format.writeUInt16LE(2, 12)
  format.writeUInt16LE(16, 14)
  const chunks = Buffer.concat([
    Buffer.from("WAVE"),
    chunk("fmt ", format),
    o.before === undefined ? Buffer.alloc(0) : chunk(...o.before),
    o.data === undefined ? Buffer.alloc(0) : chunk("data", o.data)
  ])
  return new Uint8Array(chunk("RIFF", chunks))
}
