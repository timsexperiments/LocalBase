// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** GGUF geometry of the catalog's LLMs, so memory can be planned before a download. */
import pinned from "../../assets/catalog/geometry.json" with { type: "json" }
import type { Geometry } from "../gguf/gguf.ts"
import { primary, type Spec } from "./spec.ts"

const bySha256 = new Map<string, Geometry>(Object.entries(pinned))

/** The geometry of exactly the weights a spec pins, or undefined when they aren't a catalog file. */
export const catalogGeometry = (spec: Spec): Geometry | undefined => bySha256.get(primary(spec)?.sha256 ?? "")
