// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Roots with planted secrets, as this version and the one before make them, each with a key folder of its own. */
import { Database } from "bun:sqlite"
import { ConfigProvider, Effect } from "effect"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import * as Store from "../../src/store/store.ts"
import { tempDir } from "../tempDirs.ts"

export const SECRETS = {
  hf: "hf_PLANTED_TOKEN_1",
  otel: "x-key=PLANTED_OTLP_2",
  tool: "PLANTED_TOOL_3",
  oidc: "PLANTED_OIDC_4",
  smtp: "PLANTED_SMTP_5",
  header: "PLANTED_HEADER_6"
}
export const TOOL_ID = "0b6f7c1e-93a5-4b0e-8d55-0123456789ab"

export interface Home {
  readonly root: string
  readonly db: string
  readonly keys: string
  readonly env: Record<string, string>
  readonly run: <A, E>(e: Effect.Effect<A, E>) => Promise<A>
  /** Uses the root's store, and closes it. */
  readonly store: <A, E>(f: (st: Store.Store) => Effect.Effect<A, E>) => Promise<A>
}

const KEYS = { darwin: "Library/Application Support/LocalBase/keys", win32: "Local/LocalBase/keys" }

export const home = (env: Record<string, string> = {}, dir = tempDir("lb-secrets-")): Home => {
  const root = join(dir, "root")
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const vars = { HOME: dir, LOCALAPPDATA: join(dir, "Local"), XDG_RUNTIME_DIR: join(dir, "run"), ...env }
  const run = <A, E>(e: Effect.Effect<A, E>) =>
    Effect.runPromise(e.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: vars })))))
  const db = join(root, "local-base.db")
  return {
    root,
    db,
    keys: join(dir, KEYS[process.platform as keyof typeof KEYS] ?? ".local/state/local-base/keys"),
    env: vars,
    run,
    store: (f) => run(Effect.acquireUseRelease(Store.open(db), f, (st) => Effect.ignore(st.close)))
  }
}

const write = (path: string, body: unknown) => {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path, JSON.stringify(body), { mode: 0o600 })
}

/** The files of a root with secrets as text, as the version before wrote them. */
export const plantFiles = (root: string) => {
  const provider = (id: string) => ({
    kind: "oidc",
    id,
    name: id,
    issuer: `https://${id}.example.com`,
    clientId: "cid",
    clientAuthentication: id === "idp" ? { kind: "client-secret-basic", clientSecret: SECRETS.oidc } : { kind: "none" }
  })
  write(join(root, "ui-access.json"), {
    provider: { kind: "direct", registrations: [provider("idp"), provider("public")] },
    origin: "https://localbase.example.com",
    permissions: []
  })
  write(join(root, "email-delivery.json"), {
    host: "smtp.example.com",
    port: 465,
    security: "tls",
    authentication: { kind: "password", username: "u", password: SECRETS.smtp },
    from: "a@example.com"
  })
  write(join(root, "credentials", "auth-profiles.json"), {
    profiles: [{ id: "corp", origins: ["https://models.example.com"], headers: { "X-Token": SECRETS.header } }]
  })
}

const CONFIG = `INSERT INTO config (id, root, llm_host, llm_port, ctx_size, stt_host, stt_port, selected_llm_models,
  selected_stt_models, selected_tts_models, selected_image_models, active_llm_model, active_stt_model, active_tts_model,
  active_image_model, hf_token, otel_headers, memory_system_reserve_percent, memory_system_reserve_minimum_gb,
  memory_accelerator_reserve_percent, memory_accelerator_reserve_minimum_gb)
  VALUES ('default', ?, '127.0.0.1', 1, 4096, '127.0.0.1', 2, '["m"]', '[]', '[]', '[]', 'm', '', '', '', ?, ?, 1, 1, 1, 1)`

/** A database as the version before left it: secrets as text, one of them also in a free page. */
export const plantDatabase = (h: Home) => {
  Store.createDatabase(h.db, 2)
  const db = new Database(h.db)
  db.run("PRAGMA journal_mode=WAL")
  db.run(CONFIG, [h.root, SECRETS.hf, SECRETS.otel])
  const server = `INSERT INTO tool_servers VALUES (?, 'me', '', '', '', 'Notes', 'https://notes.example/mcp', 0, '', ?, 0, 'x', 'x')`
  db.run(server, [TOOL_ID, SECRETS.tool])
  // Enough to spill to pages of its own, which the delete then frees with the secret in them.
  for (let i = 0; i < 60; i++) db.run(server, [`gone-${i}`, SECRETS.tool + "x".repeat(900)])
  db.run("DELETE FROM tool_servers WHERE id LIKE 'gone-%'")
  // A clean stop leaves a record, by which a -wal that turns up later is known to be another database's.
  db.run("PRAGMA application_id = 7")
  db.close()
  fs.writeFileSync(h.db + "-wal-owner", "7 stopped", { mode: 0o600 })
}

export const older = (env: Record<string, string> = {}): Home => {
  const h = home(env)
  plantDatabase(h)
  plantFiles(h.root)
  return h
}

/** The planted secrets that a root's files hold as text, and in which file. */
export const leaks = (root: string): Array<string> =>
  fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .flatMap((e) => {
      const bytes = fs.readFileSync(join(e.parentPath, e.name))
      return Object.values(SECRETS)
        .filter((s) => bytes.includes(s.split("=").at(-1)!))
        .map((s) => `${e.name}: ${s}`)
    })
    .sort()

export const keyFiles = (h: Home): Array<string> => (fs.existsSync(h.keys) ? fs.readdirSync(h.keys).sort() : [])
