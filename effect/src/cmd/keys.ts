// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** `init` and `keys` (cmd/localbase/keys.go). */
import { Effect } from "effect"
import { DEFAULT_KEY_SCOPES, PERMISSIONS } from "../auth/auth.ts"
import { publicKey, validScopes } from "../auth/keys.ts"
import { inputf, InputError } from "../cli/cli.ts"
import { defaultConfig, publicConfig } from "../conf/conf.ts"
import { type Cmd, withEnv } from "./common.ts"
import { memoryGB, save, storeOf } from "./env.ts"
import { noManagerWarning } from "./shared.ts"

export const initCommand = (): Cmd => ({
  name: "init",
  summary: "Initialize the LocalBase data directory",
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const cfg = defaultConfig(e.root.dir, memoryGB(e), e.catalog)
      yield* save(e, cfg)
      c.info`Initialized local-base at ${cfg.root}`
      c.info`LLM directory: ${e.root.modelsDir("llm")}`
      c.info`STT directory: ${e.root.modelsDir("stt")}`
      return { configuration: publicConfig(cfg) }
    })
  )
})

/** A comma-separated permission list, in canonical order; empty grants none. */
export const parseScopes = (v: string): Array<string> | InputError => {
  if (v.trim() === "") return []
  const scopes = validScopes(v.split(",").map((s) => s.trim()))
  if (scopes === undefined) {
    return inputf(`scopes: Invalid option: expected one of "${PERMISSIONS.join(`"|"`)}"`)
  }
  return scopes
}

const scopesOrFail = (v: string) => {
  const s = parseScopes(v)
  return s instanceof InputError ? Effect.fail(s) : Effect.succeed(s)
}

export const keysCommand = (): Cmd => ({
  name: "keys",
  summary: "Manage API keys",
  sub: [
    {
      name: "list",
      summary: "List API keys",
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const keys = yield* storeOf(e).listAPIKeys()
          const out: Array<Record<string, unknown>> = []
          if (keys.length === 0) c.info`No API keys found. Create one with: local-base keys create --name default`
          for (const k of keys) {
            let line = `${k.id} | ${k.name} | prefix=${k.prefix} | scopes=${k.scopes.join(",")} | created=${k.createdAt} | rotated=${k.lastRotatedAt}`
            if (k.expiresAt !== undefined) line += ` | expires=${k.expiresAt}`
            if (k.revokedAt !== undefined) line += ` | revoked=${k.revokedAt}`
            c.info`${line}`
            out.push(publicKey(k))
          }
          return { keys: out }
        })
      )
    },
    {
      name: "create",
      summary: "Create an API key",
      options: [
        { name: "name", value: "<label>", help: "Key label" },
        {
          name: "scopes",
          value: "<permission,...>",
          help: "Comma-separated permissions; defaults to inference and models:read. Empty grants none"
        },
        { name: "expires-days", value: "<days>", help: "Expiration period" }
      ],
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          let name = "manual"
          if (c.has("name")) {
            name = c.string("name")
            if (name === "") return yield* inputf("name: Too small: expected string to have >=1 characters")
          }
          const scopes = c.has("scopes") ? yield* scopesOrFail(c.string("scopes")) : [...DEFAULT_KEY_SCOPES]
          const days = yield* c
            .int("expires-days")
            .pipe(Effect.mapError(() => inputf("expiresDays: must be a positive integer")))
          if (days !== undefined && days <= 0) return yield* inputf("expiresDays: must be a positive integer")
          const { key: k, raw } = yield* storeOf(e).createAPIKeyExpiring(name, scopes, days ?? 0)
          yield* e.audit.keyChange("create", k)
          c.info`Created key id=${k.id} name=${k.name} prefix=${k.prefix}`
          if (!c.global.json) {
            c.info`secret=${raw}`
            c.info`Store this secret now. It is not shown again.`
          }
          return { key: publicKey(k), secret: raw }
        })
      )
    },
    {
      name: "revoke",
      summary: "Revoke an API key",
      usage: "<keyId>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const warn = yield* noManagerWarning(c, e)
          const k = yield* storeOf(e).revokeAPIKey(c.args[0] ?? "")
          yield* e.audit.keyChange("revoke", k)
          c.info`Revoked key ${k.id} (${k.name})`
          yield* warn
          return { key: publicKey(k) }
        })
      )
    },
    {
      name: "rotate",
      summary: "Rotate an API key",
      usage: "<keyId>",
      minArgs: 1,
      maxArgs: 1,
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          const { key: k, raw } = yield* storeOf(e).rotateAPIKey(c.args[0] ?? "")
          yield* e.audit.keyChange("rotate", k)
          c.info`Rotated key ${k.id} (${k.name})`
          if (!c.global.json) {
            c.info`new_secret=${raw}`
            c.info`Store this secret now. It is not shown again.`
          }
          return { key: publicKey(k), secret: raw }
        })
      )
    },
    {
      name: "scopes",
      summary: "Replace an API key's scopes",
      usage: "<keyId>",
      minArgs: 1,
      maxArgs: 1,
      options: [
        {
          name: "scopes",
          value: "<permission,...>",
          help: "Complete comma-separated permission set; empty grants none"
        }
      ],
      run: withEnv((c, e) =>
        Effect.gen(function* () {
          if (!c.has("scopes")) return yield* inputf("scopes: Invalid input: expected string, received undefined")
          const scopes = yield* scopesOrFail(c.string("scopes"))
          const k = yield* storeOf(e).setAPIKeyScopes(c.args[0] ?? "", scopes)
          yield* e.audit.keyChange("set-scopes", k)
          c.info`Updated scopes for key ${k.id}: ${k.scopes.join(",")}`
          return { key: publicKey(k) }
        })
      )
    }
  ]
})
