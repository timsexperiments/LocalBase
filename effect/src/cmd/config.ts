// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `config validate|plan|apply|show`: the declarative TOML document. None of them initializes a root: plan and show read the
 * database read-only, and apply creates the root only when it saves.
 */
import { Effect, Result } from "effect"
import { mkdirSync, readFileSync, statSync } from "node:fs"
import * as audit from "../audit/audit.ts"
import { unfinishedWrite } from "../backup/secrets.ts"
import type { Catalog } from "../catalog/catalog.ts"
import { loadRoot } from "../catalog/feed.ts"
import { type Ctx, inputf, type Option } from "../cli/cli.ts"
import { Lines } from "../cli/printable.ts"
import { errorText } from "../shared/errors.ts"
import { defaultConfig, InvalidError, summary, validateModels, validateRow } from "../conf/conf.ts"
import { compose, document, parseDocument, type Plan, planChanges, render } from "../conf/declarative.ts"
import { restartDecision } from "../conf/restart.ts"
import * as lease from "../lease/lease.ts"
import { struct } from "../shared/json.ts"
import * as root from "../root/root.ts"
import { Manager } from "../service/manager.ts"
import * as Store from "../store/store.ts"
import { UnreadableSettings } from "./busy.ts"
import { type Cmd, inputError, structDeep } from "./common.ts"
import { hostFor, memoryGB, scopedStore } from "./env.ts"
import { commandError, type CommandError, FsError } from "./errors.ts"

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

const isENOENT = (e: unknown) => typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT"

/** Reads --file (or stdin) and validates it against the catalog the root sees. */
const readDocument = (c: Ctx, dir: string) =>
  Effect.gen(function* () {
    if (!c.has("file") || c.string("file") === "") {
      return yield* inputf("file: Invalid input: expected string, received undefined")
    }
    const path = c.string("file")
    let text: string
    try {
      text = readFileSync(path === "-" ? 0 : path, "utf8")
    } catch (e) {
      if (isENOENT(e)) return yield* Effect.fail(commandError(`ENOENT: no such file or directory, open '${path}'`))
      return yield* Effect.fail(new FsError({ cause: e }))
    }
    const cat = yield* loadRoot(dir)
    const desired = parseDocument(text, cat)
    if (Result.isFailure(desired)) return yield* Effect.fail(inputError(desired.failure))
    return { desired: desired.success, cat }
  })

/** The invalid-configuration message, naming how to recreate the database. */
export const invalidConfiguration = (dir: string, detail: string): CommandError =>
  commandError(
    `Invalid LocalBase configuration in ${dir}/local-base.db: ${detail}. Repair the invalid row or run "local-base reset --root ${dir} --yes" to recreate the database.`
  )

/**
 * The saved configuration (undefined without a database) and whether a restart is pending. A
 * database that is there but can't be looked at is not a missing one.
 */
export const readConfigIfPresent = (dir: string, cat: Catalog | undefined) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = dir + "/local-base.db"
      try {
        statSync(path)
      } catch (e) {
        if (isENOENT(e)) return { cfg: undefined, pending: false }
        // There, but not to be read: not a fresh root.
        return yield* Effect.fail(new UnreadableSettings({ root: dir, cause: e }))
      }
      const msg = yield* unfinishedWrite(dir)
      if (msg !== "") return yield* Effect.fail(commandError(msg))
      const st = yield* scopedStore(Store.openReadOnly(path))
      const loaded = yield* Effect.result(st.loadConfig())
      if (loaded._tag === "Failure") {
        if (loaded.failure instanceof Store.NotConfiguredError) {
          return yield* Effect.fail(invalidConfiguration(dir, "configuration row is missing"))
        }
        return yield* Effect.fail(loaded.failure)
      }
      const cfg = loaded.success
      if (cat !== undefined) {
        const issues = validateModels(cfg, cat, false)
        if (issues.length > 0) return yield* Effect.fail(invalidConfiguration(dir, summary(issues)))
      }
      const pending = yield* st.restartPending()
      return { cfg, pending }
    })
  )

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
    const { cfg: current, pending } = yield* readConfigIfPresent(dir, cat)
    const plan = planChanges(current, desired, pending, cat)
    if (Result.isFailure(plan)) return yield* Effect.fail(inputError(plan.failure))
    printPlan(c, plan.success)
    const res = planJSON(plan.success)
    if (c.bool("detailed-exit-code") && (plan.success.changed || plan.success.pendingRestart)) PLAN_EXITS.set(res, 2)
    return res
  })

/**
 * What is owed when activation failed. If the pending restart couldn't be recorded, status won't show
 * it, so this has to.
 */
export const activationFailed = (err: unknown, markErr: unknown): CommandError =>
  markErr !== undefined
    ? commandError(
        `Configuration is saved, but activation failed: ${errorText(err)}. A restart is needed, and that couldn't be recorded either (${errorText(markErr)}), so local-base status won't show it. Run local-base restart.`
      )
    : commandError(
        `Configuration is saved, but activation failed: ${errorText(err)}. Retry local-base restart, or config apply --restart always --wait.`
      )

/** Whether the root has a database; one that is there but can't be read is not a fresh root. */
const databaseExists = (dir: string) =>
  Effect.try({
    try: () => {
      try {
        statSync(dir + "/local-base.db")
        return true
      } catch (e) {
        if (isENOENT(e)) return false
        throw e
      }
    },
    catch: (cause) => new UnreadableSettings({ root: dir, cause })
  })

const withRootStore = <A, E>(dir: string, fn: (st: Store.Store) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const rr = yield* root.init(dir)
      const st = yield* scopedStore(Store.open(rr.db))
      return yield* fn(st)
    })
  )

/** Writes the composed configuration, making the model directories first. */
const writeConfiguration = (dir: string, next: Store.Config, cat: Catalog, fresh: boolean) =>
  Effect.gen(function* () {
    if (fresh) {
      const issues = validateModels(next, cat, true)
      if (issues.length > 0) return yield* inputf(summary(issues))
    }
    const issues = validateRow(next)
    if (issues.length > 0) return yield* new InvalidError({ root: dir, issues })
    yield* withRootStore(dir, (st) =>
      Effect.gen(function* () {
        for (const k of Store.KINDS) {
          yield* Effect.try({
            try: () => mkdirSync(`${dir}/models/${k}`, { recursive: true, mode: 0o700 }),
            catch: (cause) => new FsError({ cause })
          })
        }
        yield* st.saveConfigMarking(next)
      })
    )
  })

/** Plans a desired document against the saved configuration, then saves and activates it. */
const applyDocument = (c: Ctx, policy: "auto" | "always" | "never", wait: boolean) =>
  Effect.gen(function* () {
    const dir = yield* configRoot(c)
    const { desired, cat } = yield* readDocument(c, dir)
    const held = yield* lease.operationScoped(dir, "service-start")
    const dbExists = yield* databaseExists(dir)
    if (dbExists) {
      yield* root.open(dir)
      // Applies pending migrations.
      yield* Effect.scoped(scopedStore(Store.open(dir + "/local-base.db")))
    }
    let audited: audit.Log | undefined
    const { cfg: current, pending } = yield* readConfigIfPresent(dir, cat)
    const planned = planChanges(current, desired, pending, cat)
    if (Result.isFailure(planned)) return yield* Effect.fail(inputError(planned.failure))
    const plan = planned.success
    const next = compose(current ?? defaultConfig(dir, 0, cat), desired)

    let restart = policy === "always"
    const r = new root.Root(dir)
    const m = yield* Manager.make
    if (restart || (plan.restartRequired && policy === "auto") || wait) {
      const inn = yield* m.inspect(r, false)
      const decided = restartDecision(
        policy,
        wait,
        plan.restartRequired,
        inn.service.state,
        inn.service.managerAvailable
      )
      if (Result.isFailure(decided)) return yield* Effect.fail(inputError(decided.failure))
      restart = decided.success
    }
    if (plan.changed) {
      yield* writeConfiguration(dir, next, cat, !dbExists)
      const opened = yield* Effect.result(root.open(dir))
      if (opened._tag === "Success") {
        audited = audit.make(opened.success, c.stderr)
        yield* audited.change("config", "apply", "configuration", "")
      }
    }
    if (restart) yield* withRootStore(dir, (st) => st.markRestartPending(next))
    const activate = Effect.gen(function* () {
      if (restart) yield* m.restartWithin(r, held)
      if (wait) yield* m.waitReady(r, 30_000)
    })
    const activated = yield* Effect.result(activate)
    if (activated._tag === "Failure") {
      let markErr: unknown
      if (restart) {
        const marked = yield* Effect.result(withRootStore(dir, (st) => st.markRestartPendingUnlessChanged(next)))
        if (marked._tag === "Failure") markErr = marked.failure
      }
      return yield* Effect.fail(activationFailed(activated.failure, markErr))
    }
    const after = yield* readConfigIfPresent(dir, cat)
    const activation = restart
      ? "restarted"
      : plan.restartRequired
        ? "restart-required"
        : plan.changed
          ? "hot"
          : "unchanged"
    return {
      plan: { ...plan, pendingRestart: after.pending },
      activation,
      readiness: wait ? "ready" : "not-checked",
      outcome: audited?.outcome() ?? {}
    }
  })

const runConfigApply = (c: Ctx) =>
  Effect.scoped(
    Effect.gen(function* () {
      const policy = c.has("restart") ? c.string("restart") : "auto"
      if (policy !== "auto" && policy !== "always" && policy !== "never") {
        return yield* inputf(`restart: Invalid option: expected one of "auto"|"always"|"never"`)
      }
      const { plan, activation, readiness, outcome } = yield* applyDocument(c, policy, c.bool("wait"))
      printPlan(c, plan)
      c.info`Activation: ${activation}. Readiness: ${readiness}.`
      return struct({ ...planJSON(plan), ...outcome, activation, readiness })
    })
  )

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
    const { cfg, pending } = yield* readConfigIfPresent(dir, cat)
    if (cfg === undefined)
      return yield* Effect.fail(
        commandError(
          "No configuration database here. Check --root or use local-base config show --defaults to preview settings."
        )
      )
    const doc = render(cfg)
    if (!c.global.json) {
      c.info`${new Lines(doc.replace(/\n+$/, ""))}`
      if (pending) c.error`Pending restart: saved static settings await managed startup.`
    }
    return { document: doc, pendingRestart: pending }
  })
