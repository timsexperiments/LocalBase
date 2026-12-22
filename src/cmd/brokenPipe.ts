// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Output whose reader has gone, as in `local-base models list | head -1`. */
import { isObject } from "../shared/guards.ts"

export const isBrokenPipe = (err: unknown): boolean => isObject(err) && err["code"] === "EPIPE"

/** A terminal that closed fails writes with an I/O error. */
const terminalClosed = (stream: NodeJS.WriteStream, err: unknown): boolean =>
  stream.isTTY && isObject(err) && err["code"] === "EIO"

/** Drops what is written to `stream` once its reader is gone. The command still finishes: it may be changing something. */
export const outliveReader = (stream: NodeJS.WriteStream): void => {
  stream.on("error", (err) => {
    if (!isBrokenPipe(err) && !terminalClosed(stream, err)) throw err
  })
}
