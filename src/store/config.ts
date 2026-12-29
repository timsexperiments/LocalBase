// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The single `config` row (id "default") and the pending-restart record. */
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { createHash } from "node:crypto"
import { errorText } from "../shared/errors.ts"
import { NOT_CONFIGURED_MESSAGE, NotConfiguredError, StoreError } from "./errors.ts"
import { sealChanged } from "../secrets/vault.ts"
import { HF_TOKEN, OTEL_HEADERS, type SecretDatabase } from "./secrets.ts"
import { deleteSetting, type SettingValue, setSetting, setting } from "./settings.ts"
import { transaction } from "./transactions.ts"

type Sql = SqlClient.SqlClient

/** A pool reserve: the larger of a percentage of capacity and a floor. */
export interface MemoryReserve {
  percent: number
  minimumGb: number
}

export interface Config {
  root: string
  gatewayHost: string
  gatewayPort: number
  llmHost: string
  llmPort: number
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
  /** A secret, as otelHeaders is: still encrypted when its key isn't here, so use it through secrets/envelope's usable. */
  hfToken: string
  installMissingModels: boolean
  /** "auto" | "1".."4" */
  parallel: string
  otelEndpoint: string
  otelHeaders: string
  otelSampleRatio: number
  systemReserve: MemoryReserve
  acceleratorReserve: MemoryReserve
  /** The ordered default chat models: two or more ids. Undefined means the active LLM alone. */
  defaultLlms?: Array<string> | undefined
}

/** The settings key of Config.defaultLlms. */
export const DEFAULT_LLMS_KEY = "models.default-llm-models"

/** Kinds in served order. */
export const KINDS: ReadonlyArray<string> = ["llm", "stt", "tts", "image", "video"]

/** The ordered default chat model list: defaultLlms, or the active LLM alone. */
export const defaultLlmList = (c: Pick<Config, "active" | "defaultLlms">): ReadonlyArray<string> =>
  c.defaultLlms !== undefined && c.defaultLlms.length >= 2 ? c.defaultLlms : [c.active["llm"] ?? ""]

/** Whether id is what is used when none of its kind is named. */
export const isDefault = (c: Pick<Config, "active" | "defaultLlms">, kind: string, id: string): boolean =>
  kind === "llm" ? defaultLlmList(c)[0] === id : c.active[kind] === id

/** A copy, maps and lists included. */
export const cloneConfig = (c: Config): Config => ({
  ...c,
  selected: Object.fromEntries(Object.entries(c.selected).map(([k, v]) => [k, [...v]])),
  active: { ...c.active },
  systemReserve: { ...c.systemReserve },
  acceleratorReserve: { ...c.acceleratorReserve },
  defaultLlms: c.defaultLlms === undefined ? undefined : [...c.defaultLlms]
})

export const emptyConfig = (): Config => ({
  root: "",
  gatewayHost: "",
  gatewayPort: 0,
  llmHost: "",
  llmPort: 0,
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

const CONFIG_COLUMNS = `root, gateway_host, gateway_port, llm_host, llm_port, ctx_size, ctx_mode, stt_host, stt_port,
	selected_llm_models, selected_stt_models, selected_tts_models, selected_image_models, selected_video_models,
	allow_experimental, active_llm_model, active_stt_model, active_tts_model, active_image_model, active_video_model,
	hf_token, install_missing_models, parallel, otel_endpoint, otel_headers, otel_sample_ratio,
	memory_system_reserve_percent, memory_system_reserve_minimum_gb,
	memory_accelerator_reserve_percent, memory_accelerator_reserve_minimum_gb`

type Row = Record<string, unknown>

type Kind = "string" | "integer" | "number" | "boolean"

const isKind = (v: unknown, kind: Kind): boolean => {
  switch (kind) {
    case "string":
      return typeof v === "string"
    case "integer":
      return Number.isSafeInteger(v)
    case "number":
      return typeof v === "number"
    case "boolean":
      return v === 0 || v === 1
  }
}

/** Reads a row's columns, failing on a damaged one rather than loading a zero. */
const reader = (row: Row) => {
  const read = <A>(column: string, kind: Kind): A => {
    const v = row[column]
    if (!isKind(v, kind)) throw new Error(`config column ${column} does not hold a ${kind}`)
    return v as A
  }
  return {
    str: (column: string) => read<string>(column, "string"),
    int: (column: string) => read<number>(column, "integer"),
    float: (column: string) => read<number>(column, "number"),
    bool: (column: string) => read<number>(column, "boolean") === 1
  }
}

const attempt = <A>(prefix: string, f: () => A): Effect.Effect<A, StoreError> =>
  Effect.try({ try: f, catch: (cause) => new StoreError({ message: prefix + errorText(cause), cause }) })

/** A JSON list of ids, or undefined when the text is JSON of another shape. */
export const parseIds = (text: string): Array<string> | undefined => {
  const v: unknown = JSON.parse(text)
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined
}

const fromRow = (row: Row): Config => {
  const r = reader(row)
  return {
    root: r.str("root"),
    gatewayHost: r.str("gateway_host"),
    gatewayPort: r.int("gateway_port"),
    llmHost: r.str("llm_host"),
    llmPort: r.int("llm_port"),
    ctxSize: r.int("ctx_size"),
    ctxMode: r.str("ctx_mode"),
    sttHost: r.str("stt_host"),
    sttPort: r.int("stt_port"),
    selected: {},
    active: Object.fromEntries(KINDS.map((kind) => [kind, r.str(`active_${kind}_model`)])),
    allowExperimental: r.bool("allow_experimental"),
    hfToken: r.str("hf_token"),
    installMissingModels: r.bool("install_missing_models"),
    parallel: r.str("parallel"),
    otelEndpoint: r.str("otel_endpoint"),
    otelHeaders: r.str("otel_headers"),
    otelSampleRatio: r.int("otel_sample_ratio"),
    systemReserve: {
      percent: r.float("memory_system_reserve_percent"),
      minimumGb: r.float("memory_system_reserve_minimum_gb")
    },
    acceleratorReserve: {
      percent: r.float("memory_accelerator_reserve_percent"),
      minimumGb: r.float("memory_accelerator_reserve_minimum_gb")
    }
  }
}

/** The config row, or NotConfiguredError without one. */
export const loadConfig = Effect.fnUntraced(function* ({ sql, secrets }: SecretDatabase) {
  const rows = yield* sql.unsafe<Row>(`SELECT ${CONFIG_COLUMNS} FROM config WHERE id = 'default'`)
  const row = rows[0]
  if (row === undefined) return yield* new NotConfiguredError({ message: NOT_CONFIGURED_MESSAGE })
  const c = yield* attempt("", () => fromRow(row))
  for (const kind of KINDS) {
    const column = `selected_${kind}_models`
    const ids = yield* attempt(`config ${column}: `, () => parseIds(String(row[column])))
    if (ids === undefined) return yield* new StoreError({ message: `config ${column}: not a list of ids` })
    c.selected[kind] = ids
  }
  if (c.active["llm"] === "") return yield* new StoreError({ message: "config active_llm_model is empty" })
  c.hfToken = yield* secrets.open(c.hfToken, HF_TOKEN)
  c.otelHeaders = yield* secrets.open(c.otelHeaders, OTEL_HEADERS)
  const list = yield* setting(sql, DEFAULT_LLMS_KEY)
  if (list !== undefined) {
    // Anything but a list leaves the active LLM alone as the default.
    const ids = yield* attempt("", () => parseIds(list)).pipe(Effect.orElseSucceed(() => undefined))
    if (ids !== undefined && ids.length >= 2) c.defaultLlms = ids
  }
  return c
})

export const hasConfig = (sql: Sql) =>
  Effect.map(
    sql<{ n: number }>`SELECT count(*) AS n FROM config WHERE id = 'default'`,
    (rows) => Number(rows[0]?.n ?? 0) > 0
  )

const b2i = (b: boolean) => (b ? 1 : 0)

/** saveConfig's statements, inside a caller's transaction. */
const writeConfig = Effect.fnUntraced(function* ({ sql, secrets }: SecretDatabase, c: Config) {
  const [before] = yield* sql<{ hf_token: string; otel_headers: string }>`
    SELECT hf_token, otel_headers FROM config WHERE id = 'default'`
  const hfToken = yield* sealChanged(secrets, c.hfToken, before?.hf_token ?? "", HF_TOKEN)
  const otelHeaders = yield* sealChanged(secrets, c.otelHeaders, before?.otel_headers ?? "", OTEL_HEADERS)
  const sel = KINDS.map((kind) => JSON.stringify(c.selected[kind] ?? []))
  yield* sql.unsafe(
    `INSERT INTO config (id, ${CONFIG_COLUMNS}) VALUES ('default',
		?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET root = excluded.root, gateway_host = excluded.gateway_host,
		gateway_port = excluded.gateway_port, llm_host = excluded.llm_host, llm_port = excluded.llm_port,
		ctx_size = excluded.ctx_size, ctx_mode = excluded.ctx_mode, stt_host = excluded.stt_host, stt_port = excluded.stt_port,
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
      c.llmHost,
      c.llmPort,
      c.ctxSize,
      c.ctxMode,
      c.sttHost,
      c.sttPort,
      ...sel,
      b2i(c.allowExperimental),
      ...KINDS.map((kind) => c.active[kind] ?? ""),
      hfToken,
      b2i(c.installMissingModels),
      c.parallel,
      c.otelEndpoint,
      otelHeaders,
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
  if (defaults.length >= 2) yield* setSetting(sql, DEFAULT_LLMS_KEY, JSON.stringify(defaults))
  else yield* deleteSetting(sql, DEFAULT_LLMS_KEY)
})

/** Writes the config row (insert or replace every column) and the default list, together. */
export const saveConfig = (db: SecretDatabase, c: Config) => transaction(db.sql, writeConfig(db, c))

// The listener and the memory policy are read once at startup, so saving a change to them records the
// new settings' fingerprint; a gateway that becomes ready with exactly those settings clears it.

/** Identifies the settings only a restart applies. */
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

/** The persisted config's fingerprint, or "" without a row. */
const savedStatic = Effect.fnUntraced(function* (sql: Sql) {
  const rows = yield* sql<Row>`SELECT gateway_host, gateway_port, memory_system_reserve_percent,
    memory_system_reserve_minimum_gb, memory_accelerator_reserve_percent, memory_accelerator_reserve_minimum_gb
    FROM config WHERE id = 'default'`
  const row = rows[0]
  if (row === undefined) return ""
  return yield* attempt("", () => {
    const r = reader(row)
    return staticFingerprint({
      ...emptyConfig(),
      gatewayHost: r.str("gateway_host"),
      gatewayPort: r.int("gateway_port"),
      systemReserve: {
        percent: r.float("memory_system_reserve_percent"),
        minimumGb: r.float("memory_system_reserve_minimum_gb")
      },
      acceleratorReserve: {
        percent: r.float("memory_accelerator_reserve_percent"),
        minimumGb: r.float("memory_accelerator_reserve_minimum_gb")
      }
    })
  })
})

const markPending = (sql: Sql, c: Config) =>
  sql`INSERT INTO config_activation (id, pending_static_config) VALUES ('default', ${staticFingerprint(c)})
		ON CONFLICT (id) DO UPDATE SET pending_static_config = excluded.pending_static_config`.pipe(Effect.asVoid)

/**
 * Saves the config and settings and, when the listener or memory policy changed, records a pending
 * restart. Nothing is saved unless all of it is.
 */
export const saveConfigMarking = (db: SecretDatabase, c: Config, settings: ReadonlyArray<SettingValue> = []) =>
  transaction(
    db.sql,
    Effect.gen(function* () {
      const { sql } = db
      const previous = yield* savedStatic(sql)
      yield* writeConfig(db, c)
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
    Effect.gen(function* () {
      if ((yield* savedStatic(sql)) === staticFingerprint(c)) yield* markPending(sql, c)
    })
  )

/** Whether saved static settings await a restart. */
export const restartPending = (sql: Sql) =>
  Effect.map(sql`SELECT id FROM config_activation WHERE id = 'default'`, (rows) => rows.length > 0)

/**
 * Clears the pending restart when a gateway is ready with exactly the recorded settings, and they are
 * still the saved ones.
 */
export const acknowledgeStatic = Effect.fnUntraced(function* (sql: Sql, started: Config) {
  const fp = staticFingerprint(started)
  const rows = yield* sql<{
    pending_static_config: string
  }>`SELECT pending_static_config FROM config_activation WHERE id = 'default'`
  if (rows[0] === undefined || rows[0].pending_static_config !== fp) return
  yield* transaction(
    sql,
    Effect.gen(function* () {
      if ((yield* savedStatic(sql)) !== fp) return
      yield* sql`DELETE FROM config_activation WHERE id = 'default' AND pending_static_config = ${fp}`
    })
  )
})
