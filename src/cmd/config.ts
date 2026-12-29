// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `config validate|plan|apply|show`: the declarative TOML document. None of them initializes a root: plan and show read the
 * database read-only, and apply creates the root only when it saves.
 */
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { loadRoot } from "../catalog/feed.ts"
import { type Ctx, inputf, type Option } from "../cli/cli.ts"
import { Lines } from "../cli/printable.ts"
import { applyDocument } from "../conf/apply.ts"
import { defaultConfig } from "../conf/conf.ts"
import { document, parseDocument, type Plan, planChanges, render } from "../conf/declarative.ts"
import { readSavedConfig } from "../conf/saved.ts"
import * as root from "../root/root.ts"
import { struct } from "../shared/json.ts"
import { whileWaiting } from "../shared/waiting.ts"
import { type Cmd, inputError, structDeep } from "./common.ts"
import { refreshGateway } from "./gateway.ts"
import { hostFor, memoryGB } from "./env.ts"
import { commandError, onFile } from "./errors.ts"

export const configCommand = (): Cmd => {
  const file: Option = { name: "file", value: "<path|->", help: "Versioned TOML file, or - for stdin" }
  return {
    name: "config",
    summary: "Validate, plan, apply, and show declarative configuration",
    sub: [
      {
        name: "validate",
        summary: "Validate a desired configuration without changing state",
        options: [file],
        inputExitCode: 1,
        run: runConfigValidate
      },
      {
        name: "plan",
        summary: "Compare desired configuration with persisted settings",
        inputExitCode: 1,
        options: [
          file,
          { name: "detailed-exit-code", bool: true, help: "Exit 2 for changes, 0 for no changes, 1 for errors" }
        ],
        run: runConfigPlan,
        exitCodeFor: (data) => (typeof data === "object" && data !== null ? (PLAN_EXITS.get(data) ?? 0) : 0)
      },
      {
        name: "apply",
        summary: "Atomically apply desired configuration",
        inputExitCode: 1,
        options: [
          file,
          { name: "restart", value: "<auto|always|never>", help: "Restart policy (default: auto)" },
          { name: "wait", bool: true, help: "Wait up to 30 seconds for gateway readiness" }
        ],
        run: runConfigApply
      },
      {
        name: "show",
        summary: "Emit a re-applicable TOML document with secrets omitted",
        options: [{ name: "defaults", bool: true, help: "Print hardware defaults without reading saved settings" }],
        inputExitCode: 1,
        run: runConfigShow
      }
    ]
  }
}

/** The canonical root, which need not exist. */
const configRoot = (c: Ctx) => Effect.flatMap(root.resolve(c.global.root), root.canonical)

/** Reads --file (or stdin) and validates it against the catalog the root sees. */
const readDocument = (c: Ctx, dir: string) =>
  Effect.gen(function* () {
    if (!c.has("file") || c.string("file") === "") {
      return yield* inputf("file: Invalid input: expected string, received undefined")
    }
    const path = c.string("file")
    const text = yield* onFile(path, () => readFileSync(path === "-" ? 0 : path, "utf8"))
    const cat = yield* loadRoot(dir)
    const desired = yield* Effect.fromResult(parseDocument(text, cat)).pipe(Effect.mapError(inputError))
    return { desired, cat }
  })

const printPlan = (c: Ctx, p: Plan): void => {
  if (!p.changed) c.info`No configuration changes.`
  if (p.pendingRestart) c.info`Pending restart: saved static settings await managed startup.`
  for (const ch of p.changes) {
    c.info`${ch.path}: ${JSON.stringify(ch.before) ?? "null"} -> ${JSON.stringify(ch.after) ?? "null"} [${ch.activation}]`
  }
}

const planJSON = (p: Plan) =>
  struct({
    changed: p.changed,
    restartRequired: p.restartRequired,
    pendingRestart: p.pendingRestart,
    changes: p.changes.map((ch) =>
      struct({ path: ch.path, before: structDeep(ch.before), after: structDeep(ch.after), activation: ch.activation })
    )
  })

const runConfigValidate = (c: Ctx) =>
  Effect.gen(function* () {
    const dir = yield* configRoot(c)
    const { desired } = yield* readDocument(c, dir)
    c.info`Configuration is valid (version 1).`
    return { valid: true, configuration: structDeep(document(desired)) }
  })

/** plan's exit code for its result (--detailed-exit-code). */
const PLAN_EXITS = new WeakMap<object, number>()

const runConfigPlan = (c: Ctx) =>
  Effect.gen(function* () {
    const dir = yield* configRoot(c)
    const { desired, cat } = yield* readDocument(c, dir)
    const saved = yield* readSavedConfig(dir, cat)
    const plan = yield* Effect.fromResult(planChanges(saved.config, desired, saved.pendingRestart, cat)).pipe(
      Effect.mapError(inputError)
    )
    printPlan(c, plan)
    const res = planJSON(plan)
    if (c.bool("detailed-exit-code") && (plan.changed || plan.pendingRestart)) PLAN_EXITS.set(res, 2)
    return res
  })

const runConfigApply = (c: Ctx) =>
  Effect.gen(function* () {
    const restart = c.has("restart") ? c.string("restart") : "auto"
    if (restart !== "auto" && restart !== "always" && restart !== "never") {
      return yield* inputf(`restart: Invalid option: expected one of "auto"|"always"|"never"`)
    }
    const dir = yield* configRoot(c)
    const { desired, cat } = yield* readDocument(c, dir)
    const { plan, activation, readiness, outcome } = yield* whileWaiting(
      (line) => c.error`${line}`,
      "the new configuration to take effect",
      applyDocument(dir, desired, cat, { restart, wait: c.bool("wait"), warnings: c.stderr })
    ).pipe(Effect.mapError(inputError))
    if (activation !== "restarted") yield* refreshGateway(c, new root.Root(dir))
    printPlan(c, plan)
    c.info`Activation: ${activation}. Readiness: ${readiness}.`
    return struct({ ...planJSON(plan), ...outcome, activation, readiness })
  })

const runConfigShow = (c: Ctx) =>
  Effect.gen(function* () {
    const dir = yield* configRoot(c)
    const cat = yield* loadRoot(dir)
    if (c.bool("defaults")) {
      const host = yield* hostFor
      const doc = render(defaultConfig(dir, memoryGB({ host }), cat))
      if (!c.global.json) c.info`${new Lines(doc.replace(/\n+$/, ""))}`
      return { document: doc, source: "defaults" }
    }
    const { config, pendingRestart } = yield* readSavedConfig(dir, cat)
    if (config === undefined) {
      return yield* commandError(
        "No configuration database here. Check --root or use local-base config show --defaults to preview settings."
      )
    }
    const doc = render(config)
    if (!c.global.json) {
      c.info`${new Lines(doc.replace(/\n+$/, ""))}`
      if (pendingRestart) c.error`Pending restart: saved static settings await managed startup.`
    }
    return { document: doc, pendingRestart }
  })
