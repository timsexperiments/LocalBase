// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Where /app leads, the app's not-found page, and the memory strip's refresh (welcome.go's home and
 * notFound, gauge.go's stripFragment).
 */
import { Effect } from "effect"
import * as Auth from "../auth/auth.ts"
import { EMPTY_HOST, type UI } from "./core.ts"
import { type Req, type Res, redirect } from "./http.ts"
import { hasChatModel } from "./models.ts"

/** home: the first-run hello for someone who can act on it, else Chat. */
export const home = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const p = yield* u.principal(r)
    if (r.queryGet("signin") === "failed" && !Auth.authenticated(p)) {
      u.renderLocalSignIn(w, 200, { Mode: "failed" })
      return
    }
    if (r.queryGet("signedout") === "1" && !Auth.authenticated(p)) {
      u.renderLocalSignIn(w, 200, { Mode: "signed-out", Provider: u.d.signInEnabled === true })
      return
    }
    if (Auth.authenticated(p) && Auth.can(p, "models:manage") && !hasChatModel(u)) {
      redirect(w, r, "/app/welcome", 302)
      return
    }
    redirect(w, r, "/app/chat", 302)
  })

/** notFound is the page for an address that isn't one, in the app's own clothes. */
export const notFound = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const p = yield* u.principal(r)
    if (Auth.authenticated(p) && p.permissions.length === 0) {
      yield* u.noAccess(r, w, p)
      return
    }
    w.writeHeader(404)
    if (Auth.authenticated(p)) r.principal = p
    yield* u.render(r, w, "notfound", {})
  })

/** stripFragment is the strip's refresh: 204 when nothing a person can see has changed. */
export const stripFragment = (u: UI, r: Req, w: Res) =>
  Effect.gen(function* () {
    const strip = (yield* u.memoryStrip(r)) ?? u.memoryView(EMPTY_HOST)
    if (r.header("X-Strip-Key") === strip.Key) {
      w.headers.set("Cache-Control", "no-store")
      w.writeHeader(204)
      return
    }
    yield* u.fragment(r, w, "running", "memory-strip", strip)
  })
