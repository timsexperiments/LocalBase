// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The parts of a long page that have most to do with a question, since a small model can't be given all of it. */
import { plain, terms } from "../websearch/words.ts"

const PIECE = 700
/** Where a page says what it is. */
const OPENING = 900

/** A text in pieces of about size characters that end where its lines do, if they can. */
const pieces = (text: string, size: number): Array<string> => {
  const out: Array<string> = []
  let piece = ""
  for (const line of text.split("\n")) {
    for (let at = 0; at === 0 || at < line.length; at += size) {
      const part = line.slice(at, at + size)
      if (piece !== "" && piece.length + part.length > size) {
        out.push(piece)
        piece = ""
      }
      piece += (piece === "" ? "" : "\n") + part
    }
  }
  return piece.trim() === "" ? out : [...out, piece]
}

export const passages = (text: string, question: string, max: number): string => {
  if (text.length <= max) return text
  const [opening = "", ...rest] = pieces(text, PIECE)
  const lead = opening.slice(0, OPENING)
  const wanted = terms(question)
  const inPiece = rest.map((p) => {
    const { text: words } = plain(p)
    return wanted.filter((w) => words.includes(w))
  })
  // A word in every piece says little about any of them.
  const weight = new Map(
    wanted.map((w) => [w, Math.log(1 + rest.length / (1 + inPiece.filter((ws) => ws.includes(w)).length))])
  )
  const scored = rest
    .map((piece, at) => ({ piece, at, score: inPiece[at]!.reduce((sum, w) => sum + weight.get(w)!, 0) }))
    .sort((a, b) => b.score - a.score || a.at - b.at)
  let left = max - lead.length
  const kept = scored.filter(({ piece }) => {
    if (piece.length + 8 > left) return false
    left -= piece.length + 8
    return true
  })
  let last = -1
  return kept
    .sort((a, b) => a.at - b.at)
    .reduce((out, { piece, at }) => {
      const joined = out + (at === last + 1 ? "\n" : "\n[…]\n") + piece
      last = at
      return joined
    }, lead)
}
