// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The chat models the page and the command line offer (internal/library/chat_candidates.go). */
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import { join } from "node:path"
import type { Catalog } from "../catalog/catalog.ts"
import { isDecision, isEmbedding, type Spec } from "../catalog/spec.ts"
import { complete } from "../models/inspect.ts"
import { hasTask } from "../models/model.ts"
import type { Config } from "../store/config.ts"
import type { Entry, Library } from "./library.ts"

/**
 * InstalledBytes: the bytes on disk of s's files in modelsDir when every artifact is present at its
 * expected size, else 0. It never hashes files.
 */
export const installedBytes = (modelsDir: string, s: Pick<Spec, "artifacts">): number => {
  let total = 0
  for (const a of s.artifacts) {
    let st: fs.Stats
    try {
      st = fs.statSync(join(modelsDir, a.filename))
    } catch {
      return 0
    }
    if (!st.isFile() || (a.expectedSizeBytes > 0 && st.size !== a.expectedSizeBytes)) return 0
    total += st.size
  }
  return total
}

/** A model the chat picker and `connect` offer for chat: a catalog model (spec) or an import (entry). */
export interface ChatCandidate {
  readonly id: string
  readonly spec: Spec | undefined
  readonly entry: Entry | undefined
  /** Every file it needs is here. */
  readonly ready: boolean
}

/**
 * ChatCandidates: the configuration's selected LLMs and then its active one if not selected,
 * leaving out embedding and decision models, then the imported models with the chat task. Each id
 * is listed once: an import with a catalog candidate's id is left out. A catalog model is ready when
 * installedBytes says so, in llmDir; an import when one of its variants has all its files. With no
 * library there are no imports.
 */
export const chatCandidates = Effect.fn("library.chatCandidates")(function* (
  cfg: Config,
  cat: Catalog,
  llmDir: string,
  lib: Library | undefined
) {
  const out: Array<ChatCandidate> = []
  const listed = new Set<string>()
  const ids = [...(cfg.selected["llm"] ?? [])]
  const active = cfg.active["llm"] ?? ""
  if (active !== "" && !ids.includes(active)) ids.push(active)
  for (const id of ids) {
    const s = cat.byId(id)
    if (s === undefined || s.kind !== "llm" || isEmbedding(s) || isDecision(s)) continue
    out.push({ id, spec: s, entry: undefined, ready: installedBytes(llmDir, s) > 0 })
    listed.add(id)
  }
  if (lib === undefined) return out
  const entries = yield* Effect.result(lib.entries())
  if (Result.isFailure(entries)) return out
  for (const e of entries.success) {
    if (!e.imported || !hasTask(e.model, "chat") || listed.has(e.model.id)) continue
    const ready = [...lib.inspect(e).values()].some(complete)
    out.push({ id: e.model.id, spec: undefined, entry: e, ready })
    listed.add(e.model.id)
  }
  return out
})
