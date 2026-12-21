// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// cmd/localbase: audit_test.go (TestEveryCommandIsClassified, the keys half of
// TestAccessCommandsAreAudited, TestAnAuditRecordThatCannotBeWrittenIsMentioned without the access and
// placement commands) and audit_rest_test.go's TestOtherCommandsAreAudited for this unit's commands.
// The access, backends, auth-profiles, models import/backend/delete/feed/placement and upgrade steps are
// those units'.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { join } from "node:path"
import { starterPolicy } from "../../src/auth/policy.ts"
import { Ctx } from "../../src/cli/cli.ts"
import { openEnv } from "../../src/cmd/env.ts"
import { waitGatewayIdle } from "../../src/cmd/upgrade.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import type { Command } from "../../src/cli/cli.ts"
import { app } from "../../src/cmd/app.ts"
import * as Store from "../../src/store/store.ts"
import { configuredRoot, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** auditClasses: what each command is, for the audit log (Go's table, every unit's commands). */
const auditClasses: Record<string, string> = {
  "keys list": "read",
  "keys create": "audited",
  "keys revoke": "audited",
  "keys rotate": "audited",
  "keys scopes": "audited",
  "access show": "read",
  "access cloudflare": "audited",
  "access oidc add": "audited",
  "access oidc list": "read",
  "access oidc remove": "audited",
  "access github list": "read",
  "access github remove": "audited-same-code",
  "access magic-link add": "audited",
  "access magic-link list": "read",
  "access magic-link remove": "audited",
  "access disable": "audited",
  "access email test": "not-a-change",
  "access policy test": "not-a-change",
  "access email show": "read",
  "access email configure": "audited",
  "access email disable": "audited",
  "access policy show": "read",
  "access policy apply": "audited",
  "access policy starter": "audited",
  "access policy clear": "audited",
  "access bindings adopt": "audited",
  "access users list": "read",
  "access users invite": "audited",
  "access users roles": "audited",
  "access users enable": "audited",
  "access users disable": "audited",
  "access users remove": "audited",
  "config validate": "read",
  "config plan": "read",
  "config show": "read",
  "config apply": "audited",
  configure: "audited",
  init: "not-a-change",
  reset: "audited",
  doctor: "read",
  status: "read",
  logs: "read",
  diagnostics: "read",
  version: "read",
  "models catalog": "read",
  "models recommend": "read",
  "models list": "read",
  "models show": "read",
  "models search": "read",
  "models inspect": "read",
  "models export": "read",
  "models feed refresh": "read",
  "models feed status": "read",
  "models feed use": "audited",
  "models backend": "audited",
  "models placement": "audited",
  "models delete": "audited",
  "models import": "audited",
  "models add-definition": "audited",
  "models forget-peaks": "audited",
  "models provision": "audited-not-driven",
  "models remove-weights": "audited-not-driven",
  "models install": "audited-not-driven",
  "models add": "audited-not-driven",
  "models remove-entry": "audited-not-driven",
  "models cancel": "audited-elsewhere",
  "backends list": "read",
  "backends show": "read",
  "backends add": "audited",
  "backends remove": "audited",
  "auth-profiles list": "read",
  "auth-profiles add": "audited",
  "auth-profiles remove": "audited",
  "voices list": "read",
  "voices add": "audited",
  "voices remove": "audited",
  "speech marking": "audited",
  usage: "read",
  "usage clear": "audited",
  "usage retention": "audited",
  "usage recording": "audited",
  connect: "audited-elsewhere",
  backup: "audited-elsewhere",
  restore: "audited-elsewhere",
  smoke: "audited-temporary-key",
  upgrade: "audited-temporary-key",
  "upgrade check-updates": "not-a-change",
  serve: "not-a-change",
  start: "audited-elsewhere",
  stop: "audited-elsewhere",
  restart: "audited-elsewhere",
  uninstall: "not-a-change",
  "upgrade rollback": "audited-elsewhere",
  "access login-link": "audited-elsewhere",
  "access sessions list": "read",
  "access sessions revoke": "audited-elsewhere"
}

/** The cmd-ops unit's commands, whose audit steps are in the cmd-ops describe blocks below. */
const OTHER_UNITS = [
  "access",
  "backends",
  "auth-profiles",
  "connect",
  "backup",
  "restore",
  "upgrade",
  "diagnostics",
  "models search",
  "models inspect",
  "models export",
  "models feed",
  "models backend",
  "models placement",
  "models delete",
  "models import",
  "models add",
  "models add-definition",
  "models remove-entry"
]
const otherUnits = (path: string) => OTHER_UNITS.some((p) => path === p || path.startsWith(p + " "))

const leafCommands = (prefix: string, c: Command<unknown>): Array<string> => [
  ...((c.sub ?? []).length === 0 || c.run !== undefined ? [prefix] : []),
  ...(c.sub ?? []).flatMap((s) => leafCommands(`${prefix} ${s.name}`, s))
]

interface AuditLine {
  readonly event: string
  readonly action: string
  readonly actorKind: string
  readonly targetKind: string
  readonly targetId: string
  readonly scopes: string
  readonly purpose: string
}

/** auditLines: the root's audit log, read the way a person would. */
const auditLines = (rootDir: string): Array<AuditLine> => {
  const file = join(rootDir, "logs", "audit.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const ev = JSON.parse(l) as { eventName: string; attributes?: Record<string, unknown> } // an audit record
      const a = ev.attributes ?? {}
      // Ids and permission names only: anything else needs a reason to be here.
      for (const k of Object.keys(a)) {
        expect([
          "action",
          "actor_kind",
          "actor_id",
          "target_kind",
          "target_id",
          "backend_id",
          "scopes",
          "count",
          "purpose",
          "setting",
          "value"
        ]).toContain(k)
      }
      const get = (k: string) => (typeof a[k] === "string" ? a[k] : "")
      return {
        event: ev.eventName,
        action: get("action"),
        actorKind: get("actor_kind"),
        targetKind: get("target_kind"),
        targetId: get("target_id"),
        scopes: get("scopes"),
        purpose: get("purpose")
      }
    })
}

/** run: one command with --json, its data; it must succeed. */
const runJSON = async (root: string, ...args: Array<string>): Promise<Record<string, unknown>> => {
  const r = await runApp(["--root", root, "--json", ...args])
  if (r.code !== 0) throw new Error(`${args.join(" ")}: ${r.code} ${r.out}`)
  return (JSON.parse(r.stdout.split("\n")[0] ?? "") as { data: Record<string, unknown> }).data // the envelope
}

/** Nothing a person would mind being in a log is in any of the root's logs. */
const expectNoSecrets = (root: string, secrets: Record<string, string>) => {
  const dir = join(root, "logs")
  const entries = readdirSync(dir)
  expect(entries.length).toBeGreaterThan(0)
  for (const name of entries) {
    const text = readFileSync(join(dir, name), "utf8")
    for (const [what, value] of Object.entries(secrets))
      expect({ name, what, held: text.includes(value) }).toEqual({ name, what, held: false })
  }
}

/** changedConfig: the root's configuration as config show prints it, with ctxSize changed. */
const changedConfig = async (root: string, dir: string): Promise<string> => {
  const r = await runApp(["--root", root, "config", "show"])
  if (r.code !== 0) throw new Error(r.out)
  let changed = false
  const lines = r.stdout.split("\n").map((l) => {
    if (l.split(" = ")[0] === "ctxSize" && l.includes(" = ")) {
      changed = true
      return "ctxSize = 2049"
    }
    return l
  })
  if (!changed) throw new Error(`no ctxSize in ${r.out}`)
  mkdirSync(dir, { recursive: true })
  const p = join(dir, "config.toml")
  writeFileSync(p, lines.join("\n"), { mode: 0o600 })
  return p
}

/** voiceClip: five seconds of quiet speech-rate noise, a recording a voice can be made from. */
const voiceClip = (): Uint8Array => {
  const rate = 24000
  const data = 5 * rate * 2
  const b = new Uint8Array(44 + data)
  const v = new DataView(b.buffer)
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) b[at + i] = s.charCodeAt(i)
  }
  text(0, "RIFF")
  v.setUint32(4, 36 + data, true)
  text(8, "WAVEfmt ")
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  text(36, "data")
  v.setUint32(40, data, true)
  for (let i = 0; i + 1 < data; i += 2) v.setInt16(44 + i, ((i * 7919) % 20000) - 10000, true)
  return b
}

describe("audit_test.go", () => {
  test("TestEveryCommandIsClassified", () => {
    const seen = new Set<string>()
    for (const c of app().root.sub ?? []) {
      for (const path of leafCommands(c.name, c)) {
        seen.add(path)
        expect({ path, classified: auditClasses[path] !== undefined }).toEqual({ path, classified: true })
      }
    }
    for (const path of Object.keys(auditClasses)) {
      expect({ path, isACommand: seen.has(path) }).toEqual({ path, isACommand: true })
    }
  })

  // Each keys command writes one line saying so, in the words the route for the same change uses, and
  // nothing that logs a secret.
  test("TestAccessCommandsAreAudited (keys)", async () => {
    const root = await configuredRoot(box.path())
    const secrets: Record<string, string> = {}
    let keyId = ""
    const steps: ReadonlyArray<{
      readonly command: string
      readonly args: () => Array<string>
      readonly action: string
      readonly after?: (d: Record<string, unknown>) => void
      readonly known: boolean
    }> = [
      {
        command: "keys create",
        args: () => ["keys", "create", "--name", "k", "--scopes", "models:read"],
        action: "create",
        known: false,
        after: (d) => {
          keyId = String((d["key"] as Record<string, unknown>)["id"]) // keys create's JSON
          secrets["a new key"] = String(d["secret"])
        }
      },
      {
        command: "keys scopes",
        args: () => ["keys", "scopes", keyId, "--scopes", "models:read,inference:chat"],
        action: "set-scopes",
        known: true
      },
      {
        command: "keys rotate",
        args: () => ["keys", "rotate", keyId],
        action: "rotate",
        known: true,
        after: (d) => void (secrets["a rotated key's new secret"] = String(d["secret"]))
      },
      { command: "keys revoke", args: () => ["keys", "revoke", keyId], action: "revoke", known: true }
    ]
    const ran = new Set<string>()
    for (const s of steps) {
      const before = auditLines(root).length
      const data = await runJSON(root, ...s.args())
      s.after?.(data)
      ran.add(s.command)
      expect(data["auditWritten"]).toBeUndefined()
      const lines = auditLines(root)
      expect({ command: s.command, added: lines.length - before }).toEqual({ command: s.command, added: 1 })
      const got = lines[lines.length - 1]
      expect({
        command: s.command,
        event: got?.event,
        action: got?.action,
        actor: got?.actorKind,
        kind: got?.targetKind
      }).toEqual({
        command: s.command,
        event: "audit.api-key-changed",
        action: s.action,
        actor: "cli",
        kind: "api-key"
      })
      if (s.known) expect(got?.targetId).toBe(keyId)
      else expect(got?.targetId).not.toBe("")
      expect(got?.scopes).not.toBe("")
    }
    for (const [command, cls] of Object.entries(auditClasses)) {
      if (cls === "audited" && command.startsWith("keys")) expect(ran.has(command)).toBe(true)
    }
    expectNoSecrets(root, secrets)
  })

  // A record that can't be written doesn't stop the command, and doesn't go unmentioned: on stderr, and
  // in the result for a program reading --json.
  test.each([
    [
      "the logs folder is a file",
      "not-a-file",
      (root: string) => {
        rmSync(join(root, "logs"), { recursive: true, force: true })
        writeFileSync(join(root, "logs"), "", { mode: 0o600 })
      }
    ],
    [
      "only the audit file can't be opened",
      "write-failed",
      (root: string) => {
        unlinkSync(join(root, "logs", "audit.jsonl"))
        mkdirSync(join(root, "logs", "audit.jsonl"), { mode: 0o700 })
      }
    ]
  ] as const)("TestAnAuditRecordThatCannotBeWrittenIsMentioned: %s", async (_name, cls, breakIt) => {
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const root = await configuredRoot(join(realpathSync(tmp), "root"))
    const changed = await changedConfig(root, tmp)
    breakIt(root)
    for (const args of [
      ["keys", "create", "--name", "k"],
      ["config", "apply", "--file", changed, "--restart", "never"]
    ]) {
      const r = await runApp(["--root", root, "--json", ...args])
      expect({ args, code: r.code }).toEqual({ args, code: 0 })
      expect(r.stderr).toContain(
        `Warning: this change was made, but its audit record could not be written: ${cls} (${join(root, "logs")})\n`
      )
      const env = JSON.parse(r.stdout) as { ok: boolean; data: Record<string, unknown> } // the envelope
      expect({ ok: env.ok, written: env.data["auditWritten"], error: env.data["auditError"] }).toEqual({
        ok: true,
        written: false,
        error: cls
      })
    }
  })
})

describe("audit_rest_test.go", () => {
  // The commands that change settings, models and voices write one line each, in the words their routes
  // use, with nothing a person would mind in a log.
  test("TestOtherCommandsAreAudited", async () => {
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const root = await configuredRoot(join(tmp, "root"))
    const secrets: Record<string, string> = {}
    const write = (name: string, b: Uint8Array | string) => {
      const p = join(tmp, name)
      writeFileSync(p, b, { mode: 0o600 })
      return p
    }
    const model = "qwen3.5-4b-q4_k_m"
    let voiceId = ""
    const shown = new Set<string>()
    const steps: ReadonlyArray<readonly [string, () => Promise<Array<string>>, string, string, string, string]> = [
      [
        "configure",
        async () => ["configure", "--defaults", "--no-create-key"],
        "config",
        "configure",
        "configuration",
        ""
      ],
      ["speech marking", async () => ["speech", "marking", "off"], "speech", "off", "setting", "speech-marking"],
      ["usage retention", async () => ["usage", "retention", "7"], "usage", "set-retention", "usage", ""],
      ["usage recording", async () => ["usage", "recording", "off"], "usage", "set-recording", "usage", ""],
      ["usage clear", async () => ["usage", "clear", "--yes"], "usage", "clear", "usage", ""],
      [
        "voices add",
        async () => ["voices", "add", write("voice.wav", voiceClip()), "--name", "PLANTED voice name", "--consent"],
        "voices",
        "create",
        "voice",
        "*"
      ],
      ["voices remove", async () => ["voices", "remove", voiceId], "voices", "delete", "voice", "*"],
      [
        "models forget-peaks",
        async () => {
          // A peak to forget, as a load would have recorded it.
          await run(
            Effect.scoped(
              Effect.flatMap(
                Effect.acquireRelease(Store.open(join(root, "local-base.db")), (s) => Effect.ignore(s.close)),
                (st) =>
                  st.recordObservedPeak({
                    modelId: model,
                    artifactSha256: "a".repeat(64),
                    launchShape: "default",
                    peakBytes: 2 ** 30,
                    method: "footprint"
                  })
              )
            )
          )
          return ["models", "forget-peaks", model]
        },
        "models",
        "forget-peaks",
        "model",
        model
      ],
      [
        "config apply",
        async () => ["config", "apply", "--file", await changedConfig(root, tmp), "--restart", "never"],
        "config",
        "apply",
        "configuration",
        ""
      ],
      ["reset", async () => ["reset", "--yes"], "config", "reset", "configuration", ""]
    ]
    for (const [command, args, event, action, kind, id] of steps) {
      shown.add(command)
      expect(auditClasses[command]).toBe("audited")
      const before = auditLines(root).length
      const data = await runJSON(root, ...(await args()))
      expect(data["auditWritten"]).toBeUndefined()
      const lines = auditLines(root)
      expect({ command, added: lines.length - before }).toEqual({ command, added: 1 })
      const got = lines[before]
      if (command === "voices add") voiceId = got?.targetId ?? ""
      expect({ command, event: got?.event, action: got?.action, actor: got?.actorKind, kind: got?.targetKind }).toEqual(
        {
          command,
          event: `audit.${event}-changed`,
          action,
          actor: "cli",
          kind
        }
      )
      if (id === "*") expect(got?.targetId).not.toBe("")
      else expect(got?.targetId).toBe(id)
    }

    // A first key is a key made, and says what for.
    {
      const before = auditLines(root).length
      const data = await runJSON(root, "configure", "--create-key")
      secrets["configure's key"] = String((data["createdKey"] as Record<string, unknown>)["secret"]) // configure's JSON
      const lines = auditLines(root).slice(before)
      expect(lines.length).toBe(2)
      expect(lines.some((l) => l.event === "audit.config-changed")).toBe(true)
      expect(
        lines.some(
          (l) =>
            l.event === "audit.api-key-changed" && l.action === "create" && l.purpose === "initial" && l.targetId !== ""
        )
      ).toBe(true)
    }

    // Everything of this unit's classified as audited is shown, here or for keys.
    for (const [command, cls] of Object.entries(auditClasses)) {
      if (cls !== "audited" || command.startsWith("keys") || otherUnits(command)) continue
      expect({ command, shown: shown.has(command) }).toEqual({ command, shown: true })
    }
    secrets["a voice's name"] = "PLANTED voice name"
    expectNoSecrets(root, secrets)
  })
})

/** Go's forgetBindingIssuers: the root forgets which issuer its bindings were made for. */
const forgetBindingIssuers = (dir: string) =>
  run(
    Effect.scoped(
      Effect.flatMap(
        Effect.acquireRelease(Store.open(join(dir, "local-base.db")), (s) => Effect.ignore(s.close)),
        (st) => st.sql`DELETE FROM go_binding_issuers`
      )
    )
  )

describe("audit_test.go (cmd-ops)", () => {
  // Each access command writes one line saying so, in the words the route for the same change uses, and
  // nothing that logs a secret.
  test("TestAccessCommandsAreAudited (access)", async () => {
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const root = await configuredRoot(join(tmp, "root"))
    const clientSecret = "PLANTED_oidc_client_secret_5c1f0a77e2"
    const smtpPassword = "PLANTED_smtp_password_91ae44d07b"
    const email = "planted-person@example.com"
    const invited = "planted-invited@example.com"
    const origin = "https://lb.example"
    const issuer = "https://identity.example"
    process.env["AUDIT_TEST_CLIENT_SECRET"] = clientSecret
    process.env["AUDIT_TEST_SMTP_PASSWORD"] = smtpPassword
    const policyFile = join(tmp, "policy.json")
    const secrets: Record<string, string> = { "OIDC client secret": clientSecret, "SMTP password": smtpPassword }
    let userId = ""
    const steps: ReadonlyArray<{
      readonly command: string
      readonly args: () => Promise<Array<string>>
      readonly action: string
      readonly kind: string
      readonly target?: () => string
      readonly after?: (d: Record<string, unknown>) => void
    }> = [
      {
        command: "access cloudflare",
        args: async () => [
          "access",
          "cloudflare",
          "--team-domain",
          "team.cloudflareaccess.com",
          "--audience",
          "planted-audience",
          "--origin",
          origin
        ],
        action: "configure-cloudflare",
        kind: "provider",
        target: () => "browser-access"
      },
      {
        command: "access disable",
        args: async () => ["access", "disable"],
        action: "disable",
        kind: "provider",
        target: () => "browser-access"
      },
      {
        command: "access oidc add",
        args: async () => [
          "access",
          "oidc",
          "add",
          "--id",
          "idp",
          "--name",
          "Provider",
          "--issuer",
          issuer,
          "--client-id",
          "client",
          "--client-secret-env",
          "AUDIT_TEST_CLIENT_SECRET",
          "--origin",
          origin
        ],
        action: "upsert-oidc",
        kind: "registration",
        target: () => "idp"
      },
      {
        command: "access email configure",
        args: async () => [
          "access",
          "email",
          "configure",
          "--host",
          "smtp.example",
          "--port",
          "587",
          "--security",
          "starttls",
          "--username",
          "user",
          "--password-env",
          "AUDIT_TEST_SMTP_PASSWORD",
          "--from",
          "sender@example.com"
        ],
        action: "configure-email-delivery",
        kind: "email-delivery",
        target: () => "smtp"
      },
      {
        command: "access magic-link add",
        args: async () => ["access", "magic-link", "add", "--id", "email", "--name", "Email", "--origin", origin],
        action: "upsert-magic-link",
        kind: "registration",
        target: () => "email"
      },
      {
        command: "access magic-link remove",
        args: async () => ["access", "magic-link", "remove", "email"],
        action: "remove-registration",
        kind: "registration",
        target: () => "email"
      },
      {
        command: "access policy starter",
        args: async () => ["access", "policy", "starter", "--email", email, "--issuer", issuer],
        action: "apply-policy",
        kind: "policy"
      },
      {
        command: "access users invite",
        args: async () => ["access", "users", "invite", "--email", invited, "--roles", "admin", "--issuer", issuer],
        action: "invite-user",
        kind: "user",
        after: (d) => void (userId = String((d["user"] as Record<string, unknown>)["id"])) // invite's JSON
      },
      {
        command: "access users roles",
        args: async () => ["access", "users", "roles", "--email", invited, "--roles", ""],
        action: "replace-user-roles",
        kind: "user",
        target: () => userId
      },
      {
        command: "access users disable",
        args: async () => ["access", "users", "disable", "--email", invited],
        action: "disable-user",
        kind: "user",
        target: () => userId
      },
      {
        command: "access users enable",
        args: async () => ["access", "users", "enable", "--email", invited],
        action: "enable-user",
        kind: "user",
        target: () => userId
      },
      {
        command: "access users remove",
        args: async () => ["access", "users", "remove", "--email", invited],
        action: "remove-user",
        kind: "user",
        target: () => userId
      },
      {
        command: "access policy clear",
        args: async () => ["access", "policy", "clear"],
        action: "clear-policy",
        kind: "policy",
        target: () => ""
      },
      {
        command: "access policy apply",
        args: async () => {
          writeFileSync(policyFile, JSON.stringify(starterPolicy(email, issuer)), { mode: 0o600 })
          return ["access", "policy", "apply", "--file", policyFile]
        },
        action: "apply-policy",
        kind: "policy"
      },
      {
        command: "access bindings adopt",
        args: async () => {
          await forgetBindingIssuers(root)
          return ["access", "bindings", "adopt", "--issuer", issuer]
        },
        action: "adopt-binding-issuer",
        kind: "issuer",
        target: () => issuer
      },
      {
        command: "access email disable",
        args: async () => ["access", "email", "disable"],
        action: "disable-email-delivery",
        kind: "email-delivery",
        target: () => "smtp"
      },
      {
        command: "access oidc remove",
        args: async () => ["access", "oidc", "remove", "idp"],
        action: "remove-registration",
        kind: "registration",
        target: () => "idp"
      }
    ]
    const ran = new Set<string>()
    try {
      for (const s of steps) {
        const before = auditLines(root).length
        const data = await runJSON(root, ...(await s.args()))
        s.after?.(data)
        ran.add(s.command)
        expect(data["auditWritten"]).toBeUndefined()
        const lines = auditLines(root)
        expect({ command: s.command, added: lines.length - before }).toEqual({ command: s.command, added: 1 })
        const got = lines[lines.length - 1]
        expect({
          command: s.command,
          event: got?.event,
          action: got?.action,
          actor: got?.actorKind,
          kind: got?.targetKind
        }).toEqual({ command: s.command, event: "audit.access-changed", action: s.action, actor: "cli", kind: s.kind })
        if (s.target !== undefined)
          expect({ command: s.command, id: got?.targetId }).toEqual({ command: s.command, id: s.target() })
        else expect(got?.targetId).not.toBe("")
      }
    } finally {
      delete process.env["AUDIT_TEST_CLIENT_SECRET"]
      delete process.env["AUDIT_TEST_SMTP_PASSWORD"]
    }
    for (const [command, cls] of Object.entries(auditClasses)) {
      if (cls === "audited" && command.startsWith("access"))
        expect({ command, ran: ran.has(command) }).toEqual({ command, ran: true })
    }
    expectNoSecrets(root, { ...secrets, "an email address": email, "an invited address": invited })
  }, 60_000)
})

describe("audit_rest_test.go (cmd-ops)", () => {
  // The cmd-ops commands that change backends, imports, profiles, the feed and placement write one line
  // each, in the words their routes use, with nothing a person would mind in a log.
  test("TestOtherCommandsAreAudited (cmd-ops)", async () => {
    const tmp = box.path("tmp")
    mkdirSync(tmp, { recursive: true })
    const root = await configuredRoot(join(tmp, "root"))
    const header = "PLANTED_auth_profile_header_value_77c1"
    process.env["AUDIT_TEST_HEADER"] = header
    const write = (name: string, b: string) => {
      const p = join(tmp, name)
      writeFileSync(p, b, { mode: 0o600 })
      return p
    }
    const fake = write("fake-backend", "#!/bin/sh\nexit 1\n")
    chmodSync(fake, 0o700)
    const arch = process.arch === "arm64" ? "arm64" : "x64"
    const os = process.platform === "darwin" ? "darwin" : process.platform
    const definition = JSON.stringify({
      schema: "localbase.backend/v1",
      id: "audit-fake",
      name: "Audit fake",
      engine: "fake",
      adapter: "process-openai/v1",
      tasks: ["chat"],
      formats: ["gguf"],
      capabilities: [],
      architectures: { supported: ["audittest"] },
      platforms: [{ os, arch, accelerator: "cpu" }],
      launch: {
        command: fake,
        args: ["--port", "{port}", "-m", "{model}"],
        healthPath: "/health",
        memory: { weightsFactor: 1, overheadGb: 0, assumption: "a test" }
      }
    })
    const weights = join(tmp, "audit-weights-q4_k_m.gguf")
    writeMoEGGUF(weights, 1 << 20)
    const model = "qwen3.5-4b-q4_k_m"
    let exported = ""
    const shown = new Set<string>()
    const steps: ReadonlyArray<readonly [string, () => Array<string>, string, string, string, string]> = [
      ["models feed use", () => ["models", "feed", "use", "off"], "feed", "use", "feed", ""],
      [
        "backends add",
        () => ["backends", "add", "--file", write("backend.json", definition)],
        "audit.backend-registered",
        "add",
        "backend",
        "audit-fake"
      ],
      [
        "models import",
        () => ["models", "import", weights, "--task", "chat", "--id", "audit-import", "--name", "Audit"],
        "imports",
        "import",
        "model",
        "audit-import"
      ],
      [
        "models backend",
        () => ["models", "backend", "audit-import", "--set", "audit-fake"],
        "audit.model-backend-changed",
        "set",
        "model",
        "audit-import"
      ],
      [
        "models backend",
        () => ["models", "backend", "audit-import", "--auto"],
        "audit.model-backend-changed",
        "reset",
        "model",
        "audit-import"
      ],
      [
        "models delete",
        () => ["models", "delete", "audit-import", "--yes"],
        "imports",
        "delete",
        "model",
        "audit-import"
      ],
      [
        "models add-definition",
        () => ["models", "add-definition", exported],
        "imports",
        "add-definition",
        "model",
        "audit-import"
      ],
      [
        "backends remove",
        () => ["backends", "remove", "audit-fake"],
        "audit.backend-removed",
        "remove",
        "backend",
        "audit-fake"
      ],
      [
        "auth-profiles add",
        () => [
          "auth-profiles",
          "add",
          "--id",
          "audit-profile",
          "--origin",
          "https://models.example",
          "--header-env",
          "X-Planted=AUDIT_TEST_HEADER"
        ],
        "auth-profiles",
        "add",
        "auth-profile",
        "audit-profile"
      ],
      [
        "auth-profiles remove",
        () => ["auth-profiles", "remove", "audit-profile"],
        "auth-profiles",
        "remove",
        "auth-profile",
        "audit-profile"
      ],
      ["models placement", () => ["models", "placement", model, "--reset"], "placement", "clear", "model", model]
    ]
    try {
      for (const [command, args, event, action, kind, id] of steps) {
        shown.add(command)
        expect(auditClasses[command]).toBe("audited")
        const before = auditLines(root).length
        const data = await runJSON(root, ...args())
        if (command === "models import") {
          exported = write("definition.json", (await runApp(["--root", root, "models", "export", "audit-import"])).out)
        }
        expect(data["auditWritten"]).toBeUndefined()
        const lines = auditLines(root)
        expect({ command, added: lines.length - before }).toEqual({ command, added: 1 })
        const got = lines[before]
        const want = event.startsWith("audit.") ? event : `audit.${event}-changed`
        expect({
          command,
          event: got?.event,
          action: got?.action,
          actor: got?.actorKind,
          kind: got?.targetKind
        }).toEqual({ command, event: want, action, actor: "cli", kind })
        expect({ command, id: got?.targetId }).toEqual({ command, id })
      }
    } finally {
      delete process.env["AUDIT_TEST_HEADER"]
    }

    // upgrade's temporary key: made and deleted, each line saying what for.
    {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("", { status: 200 }) })
      try {
        const before = auditLines(root).length
        const discard = { write: () => {} }
        const c = new Ctx({ root, json: false, nonInteractive: true }, discard, discard)
        await run(
          Effect.scoped(
            Effect.flatMap(openEnv(root), (e) =>
              Effect.ignore(waitGatewayIdle(c, e, `http://127.0.0.1:${server.port}`, 0, Effect.void))
            )
          )
        )
        const lines = auditLines(root).slice(before)
        expect(lines.map((l) => [l.action, l.purpose])).toEqual([
          ["create", "upgrade"],
          ["delete", "upgrade"]
        ])
        expect(lines[0]?.targetId).not.toBe("")
        expect(lines[0]?.targetId).toBe(lines[1]?.targetId ?? "")
      } finally {
        void server.stop(true)
      }
    }

    // Everything of this unit's classified as audited is shown, here or for access.
    for (const [command, cls] of Object.entries(auditClasses)) {
      if (cls !== "audited" || command.startsWith("access") || !otherUnits(command)) continue
      expect({ command, shown: shown.has(command) }).toEqual({ command, shown: true })
    }
    expectNoSecrets(root, { "an auth profile's header": header })
  }, 60_000)

  // A root whose marker is broken can't be opened, so feed use writes its setting and no audit fields.
  test("TestFeedUseWithARootThatCannotBeOpenedHasNoAuditFields", async () => {
    const dir = await configuredRoot(box.path())
    writeFileSync(join(dir, ".localbase-root.json"), "{", { mode: 0o600 })
    const r = await runApp(["--root", dir, "--json", "models", "feed", "use", "default"])
    expect(r.code).toBe(0)
    expect(r.out).toContain(`"feed"`)
    expect(r.out).not.toContain("auditWritten")
    expect(r.out).not.toContain("auditError")
  })
})
