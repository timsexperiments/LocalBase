// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Schema-2 events from log records (the slog.Handler in internal/obs/jsonl.go). Well-known
 * attributes map to top-level fields: event, category, component, runtime, request_id, error,
 * error_type, http (a group); everything else goes to `attributes`, redacted by key. The line is
 * what Go's json.Marshal writes for the same event: keys sorted, HTML characters escaped.
 */
import {
  attribute,
  boundedText,
  canonicalRoute,
  categoryFor,
  CATEGORIES,
  componentName,
  eventName,
  MAX_ATTRIBUTES,
  MAX_MESSAGE,
  RUNTIMES,
  safeRequestId
} from "./event.ts"
import { marshalSorted } from "./json.ts"
import { Sink } from "./sink.ts"

/** slog's levels. */
export const LevelDebug = -4
export const LevelInfo = 0
export const LevelWarn = 4
export const LevelError = 8

/**
 * An attribute key: an event carrying it is written to the local log but never exported (exporter
 * diagnostics).
 */
export const LOCAL_ONLY = "localbase.local_only"

export const severity = (level: number): string =>
  level >= LevelError ? "error" : level >= LevelWarn ? "warn" : level >= LevelInfo ? "info" : "debug"

/** A value made of attributes, as slog.Group: its attributes are read as if given one by one. */
export class Group {
  constructor(readonly attrs: ReadonlyArray<readonly [string, unknown]>) {}
}

/** One log record: when, how severe, the message and its attributes in order. */
export interface LogRecord {
  readonly time: Date
  readonly level: number
  readonly message: string
  readonly attrs: ReadonlyArray<readonly [string, unknown]>
  /** The recorded span this event belongs to, when a trace exporter is on. */
  readonly trace?: { readonly traceId: string; readonly spanId: string } | undefined
}

/** Connects the handler to an exporter: Export receives every written event except local ones. */
export interface Hooks {
  export?: ((line: string) => void) | undefined
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false
  const proto: unknown = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

const groupEntries = (v: unknown): ReadonlyArray<readonly [string, unknown]> | undefined =>
  v instanceof Group ? v.attrs : isPlainObject(v) ? Object.entries(v) : undefined

const text = (v: unknown): string =>
  typeof v === "string" ? v : v instanceof Error ? v.message : v === undefined || v === null ? "" : String(v)

/** The event for a record, and whether it stays local; undefined values of the record are skipped. */
export const buildEvent = (
  r: LogRecord,
  attrs: ReadonlyArray<readonly [string, unknown]> = []
): { readonly event: Record<string, unknown>; readonly localOnly: boolean } => {
  let localOnly = false
  const ev: Record<string, unknown> = {
    schemaVersion: 2,
    id: crypto.randomUUID(),
    timestamp: r.time.toISOString(),
    severity: severity(r.level),
    eventName: "localbase.event",
    category: "",
    component: "gateway",
    runtime: "gateway"
  }
  const attributes: Record<string, unknown> = {}
  let count = 0
  let errorType = "Error"
  const addAttr = (key: string, v: unknown) => {
    if (count >= MAX_ATTRIBUTES) return
    const a = attribute(key, v)
    if (a === undefined) return
    if (!Object.hasOwn(attributes, a[0])) count++
    attributes[a[0]] = a[1]
  }
  const visit = (key: string, v: unknown): void => {
    switch (key) {
      case LOCAL_ONLY:
        localOnly = true
        return
      case "event":
        ev["eventName"] = eventName(text(v))
        return
      case "category":
        if (CATEGORIES.includes(text(v))) ev["category"] = text(v)
        return
      case "runtime":
        if (RUNTIMES.includes(text(v))) ev["runtime"] = text(v)
        return
      case "component":
        ev["component"] = componentName(text(v))
        return
      case "request_id": {
        const id = safeRequestId(text(v))
        if (id !== "") ev["requestId"] = id
        return
      }
      case "error":
        ev["error"] = { type: errorType, message: boundedText(text(v), MAX_MESSAGE) }
        return
      case "error_type": {
        errorType = text(v)
        const e = ev["error"]
        if (isPlainObject(e)) e["type"] = errorType
        return
      }
      case "http": {
        const m: Record<string, unknown> = {}
        for (const [k, x] of groupEntries(v) ?? []) m[k] = x
        const p = m["path"]
        if (typeof p === "string") {
          const { route, uiPage } = canonicalRoute(p)
          m["path"] = route
          if (uiPage.startsWith("/_localbase/")) addAttr("api_route", uiPage)
          else if (uiPage !== "") addAttr("ui_route", uiPage)
        }
        ev["http"] = m
        return
      }
    }
    const group = groupEntries(v)
    if (group !== undefined) {
      for (const [k, x] of group) visit(k, x)
      return
    }
    addAttr(key, v)
  }
  for (const [k, v] of attrs) visit(k, v)
  for (const [k, v] of r.attrs) visit(k, v)
  if (ev["category"] === "") ev["category"] = categoryFor(String(ev["eventName"]))
  const msg = boundedText(r.message, MAX_MESSAGE)
  ev["message"] = msg === "" ? "Unknown error" : msg
  if (count > 0) ev["attributes"] = attributes
  if (r.trace !== undefined) ev["trace"] = { traceId: r.trace.traceId, spanId: r.trace.spanId }
  return { event: ev, localOnly }
}

/** Writes records as schema-2 events to a sink, and audit.* events to its audit file too. */
export class Handler {
  readonly hooks: Hooks

  constructor(
    readonly sink: Sink,
    readonly level: number = LevelInfo,
    readonly attrs: ReadonlyArray<readonly [string, unknown]> = [],
    hooks?: Hooks
  ) {
    this.hooks = hooks ?? {}
  }

  enabled(level: number): boolean {
    return level >= this.level
  }

  /** A handler that adds these attributes to every record, sharing this one's hooks. */
  withAttrs(attrs: ReadonlyArray<readonly [string, unknown]>): Handler {
    return new Handler(this.sink, this.level, [...this.attrs, ...attrs], this.hooks)
  }

  handle(r: LogRecord): void {
    const { event, localOnly } = buildEvent(r, this.attrs)
    const line = marshalSorted(event)
    this.sink.writeLine(line + "\n")
    if (Sink.isAudit(String(event["eventName"]))) this.sink.writeAudit(line + "\n")
    if (!localOnly) this.hooks.export?.(line)
  }

  /** slog's Logger.Info and friends, for code that logs outside an Effect (the command line). */
  log(level: number, message: string, ...attrs: ReadonlyArray<readonly [string, unknown]>): void {
    if (!this.enabled(level)) return
    this.handle({ time: new Date(), level, message, attrs })
  }
}
