// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The single `config` row (id "default") and the pending-restart record (internal/store/config.go,
 * activation.go). Row-level checks only; catalog checks live with the conf unit.
 */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { createHash } from "node:crypto"
import { marshal } from "../lease/record.ts"
import { NOT_CONFIGURED_MESSAGE, NotConfiguredError, StoreError } from "./errors.ts"
import { now, type SettingValue, setSetting, setting } from "./localSchema.ts"
import { transaction } from "./transactions.ts"

type Sql = SqlClient.SqlClient

/** A pool reserve: the larger of a percentage of capacity and a floor. */
export interface MemoryReserve {
  percent: number
  minimumGb: number
}

/** The config row. Fields are mutable, as Go's struct is copied and changed. */
export interface Config {
  root: string
  gatewayHost: string
  gatewayPort: number
  /** LLM backend host and port. */
  host: string
  port: number
  ctxSize: number
  /** "auto" | "explicit" */
  ctxMode: string
  sttHost: string
  sttPort: number
  /** kind -> selected ids */
  selected: Record<string, Array<string>>
  /** kind -> active id */
  active: Record<string, string>
  allowExperimental: boolean
  hfToken: string
  installMissingModels: boolean
  /** "auto" | "1".."4" */
  parallel: string
  otelEndpoint: string
  otelHeaders: string
  otelSampleRatio: number
  systemReserve: MemoryReserve
  acceleratorReserve: MemoryReserve
  /**
   * The ordered default chat model list (Go only, stored in go_settings, DESIGN §18): two or more
   * ids; undefined means the active LLM alone, as in TS.
   */
  defaultLlms?: Array<string> | undefined
}

/** The go_settings key of Config.defaultLlms. */
export const DEFAULT_LLMS_KEY = "models.default-llm-models"

/** Kinds in served order. */
export const KINDS: ReadonlyArray<string> = ["llm", "stt", "tts", "image", "video"]

/** The ordered default chat model list: defaultLlms, or the active LLM alone. */
export const defaultLlmList = (c: Config): ReadonlyArray<string> =>
  c.defaultLlms !== undefined && c.defaultLlms.length >= 2 ? c.defaultLlms : [c.active["llm"] ?? ""]

/** A copy, maps and lists included. */
export const cloneConfig = (c: Config): Config => ({
  ...c,
  selected: Object.fromEntries(Object.entries(c.selected).map(([k, v]) => [k, [...v]])),
  active: { ...c.active },
  systemReserve: { ...c.systemReserve },
  acceleratorReserve: { ...c.acceleratorReserve },
  defaultLlms: c.defaultLlms === undefined ? undefined : [...c.defaultLlms]
})

/** A config with every field at Go's zero value. */
export const emptyConfig = (): Config => ({
  root: "",
  gatewayHost: "",
  gatewayPort: 0,
  host: "",
  port: 0,
  ctxSize: 0,
  ctxMode: "",
  sttHost: "",
  sttPort: 0,
  selected: {},
  active: {},
  allowExperimental: false,
  hfToken: "",
  installMissingModels: false,
  parallel: "",
  otelEndpoint: "",
  otelHeaders: "",
  otelSampleRatio: 0,
  systemReserve: { percent: 0, minimumGb: 0 },
  acceleratorReserve: { percent: 0, minimumGb: 0 }
})

const CONFIG_COLUMNS = `root, gateway_host, gateway_port, host, port, ctx_size, ctx_mode, stt_host, stt_port,
	selected_llm_models, selected_stt_models, selected_tts_models, selected_image_models, selected_video_models,
	allow_experimental, active_llm_model, active_stt_model, active_tts_model, active_image_model, active_video_model,
	hf_token, install_missing_models, parallel, otel_endpoint, otel_headers, otel_sample_ratio,
	memory_system_reserve_percent, memory_system_reserve_minimum_gb,
	memory_accelerator_reserve_percent, memory_accelerator_reserve_minimum_gb`

type Row = Record<string, unknown>

/**
 * Go's row.Scan into string, int, float64 and bool fields (database/sql's convertAssign over what
 * modernc returns): NULL fails for every one, a number field takes only text that parses as one, an
 * int no fraction, and a bool only 0, 1 or strconv.ParseBool's words. A damaged row fails as in Go
 * rather than loading zeros.
 */
class Scanner {
  constructor(
    private readonly r: Row,
    private readonly columns: ReadonlyArray<string>
  ) {}

  private fail(k: string, why: string): never {
    throw new Error(`sql: Scan error on column index ${this.columns.indexOf(k)}, name ${JSON.stringify(k)}: ${why}`)
  }

  private raw(k: string, type: string): unknown {
    const v = this.r[k]
    if (v === null || v === undefined) this.fail(k, `converting NULL to ${type} is unsupported`)
    return v instanceof Uint8Array ? new TextDecoder().decode(v) : v
  }

  str(k: string): string {
    const v = this.raw(k, "string")
    return typeof v === "string" ? v : String(v)
  }

  int(k: string): number {
    const v = this.raw(k, "int")
    if (typeof v === "number" && Number.isSafeInteger(v)) return v
    if (typeof v === "bigint") return Number(v)
    if (typeof v === "string" && /^[+-]?\d+$/.test(v) && Number.isSafeInteger(Number(v))) return Number(v)
    return this.fail(
      k,
      `converting driver.Value type ${typeof v} (${JSON.stringify(String(v))}) to a int: invalid syntax`
    )
  }

  float(k: string): number {
    const v = this.raw(k, "float64")
    if (typeof v === "number") return v
    if (typeof v === "bigint") return Number(v)
    if (typeof v === "string" && v.trim() === v && v !== "" && !Number.isNaN(Number(v))) return Number(v)
    return this.fail(
      k,
      `converting driver.Value type ${typeof v} (${JSON.stringify(String(v))}) to a float64: invalid syntax`
    )
  }

  bool(k: string): boolean {
    const v = this.raw(k, "bool")
    if (v === 1 || v === 1n || v === true) return true
    if (v === 0 || v === 0n || v === false) return false
    if (typeof v === "string") {
      if (["1", "t", "T", "TRUE", "true", "True"].includes(v)) return true
      if (["0", "f", "F", "FALSE", "false", "False"].includes(v)) return false
    }
    return this.fail(k, `sql/driver: couldn't convert ${JSON.stringify(String(v))} into type bool`)
  }
}

/** The names in a column list, in order, for Scan's "column index". */
const columnNames = (list: string): ReadonlyArray<string> => list.split(",").map((s) => s.trim())

/**
 * A JSON list of ids, as Go's json.Unmarshal into []string reads it: null is no list, and a null
 * element is "". Anything else that isn't a list of strings fails.
 */
export const parseIds = (text: string): Array<string> | undefined => {
  const v: unknown = JSON.parse(text)
  if (v === null) return []
  if (!Array.isArray(v) || !v.every((x) => x === null || typeof x === "string")) return undefined
  return v.map((x: string | null) => x ?? "")
}

/** A Scan failure, as Go returns it unwrapped. */
const scanned = <A>(f: () => A): Effect.Effect<A, StoreError> =>
  Effect.try({
    try: f,
    catch: (cause) => new StoreError({ message: cause instanceof Error ? cause.message : String(cause), cause })
  })

const CONFIG_COLUMN_NAMES = columnNames(CONFIG_COLUMNS)

/** LoadConfig: the config row, or NotConfiguredError without one. */
export const loadConfig = Effect.fn("store.loadConfig")(function* (sql: Sql) {
  const rows = yield* sql.unsafe<Row>(`SELECT ${CONFIG_COLUMNS} FROM config WHERE id = 'default'`)
  const r = rows[0]
  if (r === undefined) return yield* new NotConfiguredError({ message: NOT_CONFIGURED_MESSAGE })
  const { c, sel, act } = yield* scanned(() => {
    const s = new Scanner(r, CONFIG_COLUMN_NAMES)
    const c: Config = {
      ...emptyConfig(),
      root: s.str("root"),
      gatewayHost: s.str("gateway_host"),
      gatewayPort: s.int("gateway_port"),
      host: s.str("host"),
      port: s.int("port"),
      ctxSize: s.int("ctx_size"),
      ctxMode: s.str("ctx_mode"),
      sttHost: s.str("stt_host"),
      sttPort: s.int("stt_port"),
      allowExperimental: false,
      hfToken: "",
      installMissingModels: false,
      parallel: "",
      otelEndpoint: "",
      otelHeaders: "",
      otelSampleRatio: 0
    }
    // In Scan's column order, so the first bad column is the one named.
    const sel = KINDS.map((kind) => s.str(`selected_${kind}_models`))
    c.allowExperimental = s.bool("allow_experimental")
    const act = KINDS.map((kind) => s.str(`active_${kind}_model`))
    c.hfToken = s.str("hf_token")
    c.installMissingModels = s.bool("install_missing_models")
    c.parallel = s.str("parallel")
    c.otelEndpoint = s.str("otel_endpoint")
    c.otelHeaders = s.str("otel_headers")
    c.otelSampleRatio = s.int("otel_sample_ratio")
    c.systemReserve = {
      percent: s.float("memory_system_reserve_percent"),
      minimumGb: s.float("memory_system_reserve_minimum_gb")
    }
    c.acceleratorReserve = {
      percent: s.float("memory_accelerator_reserve_percent"),
      minimumGb: s.float("memory_accelerator_reserve_minimum_gb")
    }
    return { c, sel, act }
  })
  for (const [i, kind] of KINDS.entries()) {
    const column = `selected_${kind}_models`
    const ids = yield* Effect.try({
      try: () => parseIds(sel[i] ?? ""),
      catch: (cause) =>
        new StoreError({
          message: `config ${column}: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause
        })
    })
    if (ids === undefined) return yield* new StoreError({ message: `config ${column}: not a list of ids` })
    c.selected[kind] = ids
    c.active[kind] = act[i] ?? ""
  }
  if (c.active["llm"] === "") return yield* new StoreError({ message: "config active_llm_model is empty" })
  // A database TS created and Go has only read has no go_settings table.
  const v = yield* setting(sql, DEFAULT_LLMS_KEY).pipe(Effect.orElseSucceed(() => undefined))
  if (v !== undefined) {
    try {
      const ids = parseIds(v)
      if (ids !== undefined && ids.length >= 2) c.defaultLlms = ids
    } catch {
      // not a list: the active LLM alone
    }
  }
  return c
})

/** Whether the config row exists. */
export const hasConfig = (sql: Sql) =>
  Effect.map(
    sql<{ n: number }>`SELECT count(*) AS n FROM config WHERE id = 'default'`,
    (rows) => Number(rows[0]?.n ?? 0) > 0
  )

const b2i = (b: boolean) => (b ? 1 : 0)

/** saveConfig's statements, inside a caller's transaction. */
const writeConfig = Effect.fn("store.writeConfig")(function* (sql: Sql, c: Config) {
  const sel = KINDS.map((kind) => marshal(c.selected[kind] ?? []))
  yield* sql.unsafe(
    `INSERT INTO config (id, ${CONFIG_COLUMNS}) VALUES ('default',
		?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET root = excluded.root, gateway_host = excluded.gateway_host,
		gateway_port = excluded.gateway_port, host = excluded.host, port = excluded.port, ctx_size = excluded.ctx_size,
		ctx_mode = excluded.ctx_mode, stt_host = excluded.stt_host, stt_port = excluded.stt_port,
		selected_llm_models = excluded.selected_llm_models, selected_stt_models = excluded.selected_stt_models,
		selected_tts_models = excluded.selected_tts_models, selected_image_models = excluded.selected_image_models,
		selected_video_models = excluded.selected_video_models, allow_experimental = excluded.allow_experimental,
		active_llm_model = excluded.active_llm_model, active_stt_model = excluded.active_stt_model,
		active_tts_model = excluded.active_tts_model, active_image_model = excluded.active_image_model,
		active_video_model = excluded.active_video_model, hf_token = excluded.hf_token,
		install_missing_models = excluded.install_missing_models, parallel = excluded.parallel,
		otel_endpoint = excluded.otel_endpoint, otel_headers = excluded.otel_headers,
		otel_sample_ratio = excluded.otel_sample_ratio,
		memory_system_reserve_percent = excluded.memory_system_reserve_percent,
		memory_system_reserve_minimum_gb = excluded.memory_system_reserve_minimum_gb,
		memory_accelerator_reserve_percent = excluded.memory_accelerator_reserve_percent,
		memory_accelerator_reserve_minimum_gb = excluded.memory_accelerator_reserve_minimum_gb`,
    [
      c.root,
      c.gatewayHost,
      c.gatewayPort,
      c.host,
      c.port,
      c.ctxSize,
      c.ctxMode,
      c.sttHost,
      c.sttPort,
      ...sel,
      b2i(c.allowExperimental),
      ...KINDS.map((kind) => c.active[kind] ?? ""),
      c.hfToken,
      b2i(c.installMissingModels),
      c.parallel,
      c.otelEndpoint,
      c.otelHeaders,
      c.otelSampleRatio,
      c.systemReserve.percent,
      c.systemReserve.minimumGb,
      c.acceleratorReserve.percent,
      c.acceleratorReserve.minimumGb
    ]
  )
  // A default that is no longer selected leaves the list; one left is the active LLM alone.
  const selectedLlm = c.selected["llm"] ?? []
  const defaults = (c.defaultLlms ?? []).filter((id) => selectedLlm.includes(id))
  if (defaults.length >= 2) {
    yield* sql`INSERT INTO go_settings (key, value, updated_at) VALUES (${DEFAULT_LLMS_KEY}, ${marshal(defaults)}, ${now()})
			ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  } else {
    yield* sql`DELETE FROM go_settings WHERE key = ${DEFAULT_LLMS_KEY}`
  }
})

/** SaveConfig: writes the config row (insert or replace every column) and the default list, together. */
export const saveConfig = (sql: Sql, c: Config) => transaction(sql, "store.SaveConfig", writeConfig(sql, c))

// The pending-restart record (TS activation.ts). The listener and the memory policy are read once at
// startup, so saving a change to them records the new settings' fingerprint in config_activation; a
// managed gateway that becomes ready with exactly those settings clears it. The fingerprint is the TS
// one, so either implementation reads the other's record.

/**
 * sha256 of JSON.stringify([gatewayHost, gatewayPort, system percent, system minimumGb, accelerator
 * percent, accelerator minimumGb]).
 */
export const staticFingerprint = (c: Config): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        c.gatewayHost,
        Math.trunc(c.gatewayPort),
        c.systemReserve.percent,
        c.systemReserve.minimumGb,
        c.acceleratorReserve.percent,
        c.acceleratorReserve.minimumGb
      ])
    )
    .digest("hex")

const STATIC_COLUMN_NAMES = [
  "gateway_host",
  "gateway_port",
  "memory_system_reserve_percent",
  "memory_system_reserve_minimum_gb",
  "memory_accelerator_reserve_percent",
  "memory_accelerator_reserve_minimum_gb"
]

/** The persisted config's fingerprint, or "" without a row. */
const savedStatic = Effect.fn("store.savedStatic")(function* (sql: Sql) {
  const rows = yield* sql<Row>`SELECT gateway_host, gateway_port, memory_system_reserve_percent,
		memory_system_reserve_minimum_gb, memory_accelerator_reserve_percent, memory_accelerator_reserve_minimum_gb
		FROM config WHERE id = 'default'`
  const r = rows[0]
  if (r === undefined) return ""
  return yield* scanned(() => {
    const s = new Scanner(r, STATIC_COLUMN_NAMES)
    return staticFingerprint({
      ...emptyConfig(),
      gatewayHost: s.str("gateway_host"),
      gatewayPort: s.int("gateway_port"),
      systemReserve: {
        percent: s.float("memory_system_reserve_percent"),
        minimumGb: s.float("memory_system_reserve_minimum_gb")
      },
      acceleratorReserve: {
        percent: s.float("memory_accelerator_reserve_percent"),
        minimumGb: s.float("memory_accelerator_reserve_minimum_gb")
      }
    })
  })
})

const markPending = (sql: Sql, c: Config) =>
  sql`INSERT INTO config_activation (id, pending_static_config) VALUES ('default', ${staticFingerprint(c)})
		ON CONFLICT (id) DO UPDATE SET pending_static_config = excluded.pending_static_config`.pipe(Effect.asVoid)

/**
 * SaveConfigMarking: saves the config and, in the same transaction, records a pending restart when
 * the listener or memory policy changed (TS persistConfiguration), and writes settings, in order.
 * Nothing is saved unless all of it is.
 */
export const saveConfigMarking = (sql: Sql, c: Config, settings: ReadonlyArray<SettingValue> = []) =>
  transaction(
    sql,
    "store.SaveConfigMarking",
    Effect.gen(function* () {
      const previous = yield* savedStatic(sql)
      yield* writeConfig(sql, c)
      if (previous !== staticFingerprint(c)) yield* markPending(sql, c)
      for (const v of settings) yield* setSetting(sql, v.key, v.value)
    })
  )

/** Records c's static settings as awaiting a restart. */
export const markRestartPending = (sql: Sql, c: Config) => markPending(sql, c)

/** Re-marks c after a failed restart, unless the saved settings have moved on since. */
export const markRestartPendingUnlessChanged = (sql: Sql, c: Config) =>
  transaction(
    sql,
    "store.MarkRestartPendingUnlessChanged",
    Effect.gen(function* () {
      if ((yield* savedStatic(sql)) === staticFingerprint(c)) yield* markPending(sql, c)
    })
  )

/** Whether saved static settings await a restart. */
export const restartPending = (sql: Sql) =>
  Effect.map(sql`SELECT id FROM config_activation WHERE id = 'default'`, (rows) => rows.length > 0)

/**
 * Clears the pending restart when a managed gateway is ready with exactly the recorded settings, and
 * they are still the saved ones (TS acknowledgeStaticConfiguration).
 */
export const acknowledgeStatic = Effect.fn("store.acknowledgeStatic")(function* (sql: Sql, started: Config) {
  const fp = staticFingerprint(started)
  const rows = yield* sql<{
    pending_static_config: string
  }>`SELECT pending_static_config FROM config_activation WHERE id = 'default'`
  if (rows[0] === undefined || rows[0].pending_static_config !== fp) return
  yield* transaction(
    sql,
    "store.AcknowledgeStatic",
    Effect.gen(function* () {
      if ((yield* savedStatic(sql)) !== fp) return
      yield* sql`DELETE FROM config_activation WHERE id = 'default' AND pending_static_config = ${fp}`
    })
  )
})
