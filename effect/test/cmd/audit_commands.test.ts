import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  chmodSync,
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
import { auditLog, cliOn, configuredRoot, onStore, run, runApp, sandbox } from "./harness.ts"

const box = sandbox()

/** What each command is, for the audit log. */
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

/** The root's audit records. They hold ids and permission names only. */
const auditLines = (rootDir: string): Array<AuditLine> => {
  return auditLog(rootDir).map((ev) => {
    const a = ev.attributes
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

/** the root's configuration as config show prints it, with ctxSize changed. */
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

/** five seconds of quiet speech-rate noise, a recording a voice can be made from. */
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

interface Step {
  readonly command: string
  readonly args: () => Array<string> | Promise<Array<string>>
  /** "access" stands for audit.access-changed; a name starting "audit." is taken whole. */
  readonly event: string
  readonly action: string
  readonly kind: string
  /** The exact target id; any non-empty one when omitted. */
  readonly target?: () => string
  readonly after?: (data: Record<string, unknown>) => void | Promise<void>
}

const step = (
  command: string,
  args: Step["args"],
  event: string,
  action: string,
  kind: string,
  target?: string | (() => string),
  after?: Step["after"]
): Step => ({
  command,
  args,
  event,
  action,
  kind,
  ...(target === undefined ? {} : { target: typeof target === "string" ? () => target : target }),
  ...(after === undefined ? {} : { after })
})

const driven = new Set<string>()

/** Runs each step and expects exactly one record from it, saying what the step says. */
const expectAudited = async (root: string, steps: ReadonlyArray<Step>) => {
  for (const s of steps) {
    const { command, event, action, kind } = s
    driven.add(command)
    const before = auditLines(root).length
    const data = await cliOn(root).json(...(await s.args()))
    await s.after?.(data)
    expect(data["auditWritten"]).toBeUndefined()
    const added = auditLines(root).slice(before)
    const got = added[0]
    expect({
      command,
      added: added.length,
      event: got?.event,
      action: got?.action,
      actor: got?.actorKind,
      kind: got?.targetKind
    }).toEqual({
      command,
      added: 1,
      event: event.startsWith("audit.") ? event : `audit.${event}-changed`,
      action,
      actor: "cli",
      kind
    })
    if (s.target === undefined) expect(got?.targetId).not.toBe("")
    else expect({ command, id: got?.targetId }).toEqual({ command, id: s.target() })
  }
}

/** A new root in a directory of its own, and a writer of private files beside it. */
const scratchRoot = async () => {
  const tmp = box.path("tmp")
  mkdirSync(tmp, { recursive: true })
  const root = await configuredRoot(join(realpathSync(tmp), "root"))
  const write = (name: string, content: Uint8Array | string) => {
    const path = join(tmp, name)
    writeFileSync(path, content, { mode: 0o600 })
    return path
  }
  return { tmp, root, write }
}

const onRoot = <A, E>(root: string, f: (st: Store.Store) => Effect.Effect<A, E>) =>
  onStore(join(root, "local-base.db"), f)

describe("audit", () => {
  test("every command is classified", () => {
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

  test("keys commands are audited", async () => {
    const root = await configuredRoot(box.path())
    const secrets: Record<string, string> = {}
    let keyId = ""
    const id = () => keyId
    const key = (
      name: string,
      args: () => Array<string>,
      action: string,
      target?: () => string,
      after?: Step["after"]
    ) => step(name, args, "audit.api-key-changed", action, "api-key", target, after)
    await expectAudited(root, [
      key(
        "keys create",
        () => ["keys", "create", "--name", "k", "--scopes", "models:read"],
        "create",
        undefined,
        (d) => {
          keyId = String((d["key"] as Record<string, unknown>)["id"])
          secrets["a new key"] = String(d["secret"])
        }
      ),
      key("keys scopes", () => ["keys", "scopes", keyId, "--scopes", "models:read,inference:chat"], "set-scopes", id),
      key(
        "keys rotate",
        () => ["keys", "rotate", keyId],
        "rotate",
        id,
        (d) => {
          secrets["a rotated secret"] = String(d["secret"])
        }
      ),
      key("keys revoke", () => ["keys", "revoke", keyId], "revoke", id)
    ])
    for (const line of auditLines(root).filter((l) => l.event === "audit.api-key-changed"))
      expect(line.scopes).not.toBe("")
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
  ] as const)("an audit record that cannot be written is mentioned: %s", async (_name, cls, breakIt) => {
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

  test("settings, voices and reset are audited", async () => {
    const { tmp, root, write } = await scratchRoot()
    const model = "qwen3.5-4b-q4_k_m"
    let voiceId = ""
    await expectAudited(root, [
      step(
        "configure",
        () => ["configure", "--defaults", "--no-create-key"],
        "config",
        "configure",
        "configuration",
        ""
      ),
      step("speech marking", () => ["speech", "marking", "off"], "speech", "off", "setting", "speech-marking"),
      step("usage retention", () => ["usage", "retention", "7"], "usage", "set-retention", "usage", ""),
      step("usage recording", () => ["usage", "recording", "off"], "usage", "set-recording", "usage", ""),
      step("usage clear", () => ["usage", "clear", "--yes"], "usage", "clear", "usage", ""),
      step(
        "voices add",
        () => ["voices", "add", write("voice.wav", voiceClip()), "--name", "PLANTED voice name", "--consent"],
        "voices",
        "create",
        "voice",
        undefined,
        () => void (voiceId = auditLines(root).at(-1)?.targetId ?? "")
      ),
      step("voices remove", () => ["voices", "remove", voiceId], "voices", "delete", "voice"),
      step(
        "models forget-peaks",
        async () => {
          // A peak to forget, as a load would have recorded it.
          await onRoot(root, (st) =>
            st.recordObservedPeak({
              modelId: model,
              artifactSha256: "a".repeat(64),
              launchShape: "default",
              peakBytes: 2 ** 30,
              method: "footprint"
            })
          )
          return ["models", "forget-peaks", model]
        },
        "models",
        "forget-peaks",
        "model",
        model
      ),
      step(
        "config apply",
        async () => ["config", "apply", "--file", await changedConfig(root, tmp), "--restart", "never"],
        "config",
        "apply",
        "configuration",
        ""
      ),
      step("reset", () => ["reset", "--yes"], "config", "reset", "configuration", "")
    ])
    expectNoSecrets(root, { "a voice's name": "PLANTED voice name" })
  })

  test("a first key from configure is audited as one", async () => {
    const root = await configuredRoot(box.path())
    const data = await cliOn(root).json("configure", "--create-key")
    const added = auditLines(root).slice(-2)
    expect(added.map((l) => [l.event, l.action, l.purpose])).toEqual([
      ["audit.config-changed", "configure", ""],
      ["audit.api-key-changed", "create", "initial"]
    ])
    expectNoSecrets(root, { "configure's key": String((data["createdKey"] as Record<string, unknown>)["secret"]) })
  })

  test("access commands are audited", async () => {
    const { root, write } = await scratchRoot()
    const clientSecret = "PLANTED_oidc_client_secret_5c1f0a77e2"
    const smtpPassword = "PLANTED_smtp_password_91ae44d07b"
    const email = "planted-person@example.com"
    const invited = "planted-invited@example.com"
    const origin = "https://lb.example"
    const issuer = "https://identity.example"
    process.env["AUDIT_TEST_CLIENT_SECRET"] = clientSecret
    process.env["AUDIT_TEST_SMTP_PASSWORD"] = smtpPassword
    let userId = ""
    const access = (
      command: string,
      args: Array<string> | (() => Promise<Array<string>> | Array<string>),
      action: string,
      kind: string,
      target?: string | (() => string),
      after?: Step["after"]
    ) =>
      step(`access ${command}`, typeof args === "function" ? args : () => args, "access", action, kind, target, after)
    const run = (...args: Array<string>) => ["access", ...args]
    const user = () => userId
    const onUser = (command: string, action: string, ...more: Array<string>) =>
      access(`users ${command}`, run("users", command, "--email", invited, ...more), action, "user", user)
    try {
      await expectAudited(root, [
        access(
          "cloudflare",
          run(
            "cloudflare",
            "--team-domain",
            "team.cloudflareaccess.com",
            "--audience",
            "planted-audience",
            "--origin",
            origin
          ),
          "configure-cloudflare",
          "provider",
          "browser-access"
        ),
        access("disable", run("disable"), "disable", "provider", "browser-access"),
        access(
          "oidc add",
          run(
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
          ),
          "upsert-oidc",
          "registration",
          "idp"
        ),
        access(
          "email configure",
          run(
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
          ),
          "configure-email-delivery",
          "email-delivery",
          "smtp"
        ),
        access(
          "magic-link add",
          run("magic-link", "add", "--id", "email", "--name", "Email", "--origin", origin),
          "upsert-magic-link",
          "registration",
          "email"
        ),
        access(
          "magic-link remove",
          run("magic-link", "remove", "email"),
          "remove-registration",
          "registration",
          "email"
        ),
        access(
          "policy starter",
          run("policy", "starter", "--email", email, "--issuer", issuer),
          "apply-policy",
          "policy"
        ),
        access(
          "users invite",
          run("users", "invite", "--email", invited, "--roles", "admin", "--issuer", issuer),
          "invite-user",
          "user",
          undefined,
          (d) => void (userId = String((d["user"] as Record<string, unknown>)["id"]))
        ),
        onUser("roles", "replace-user-roles", "--roles", ""),
        onUser("disable", "disable-user"),
        onUser("enable", "enable-user"),
        onUser("remove", "remove-user"),
        access("policy clear", run("policy", "clear"), "clear-policy", "policy", ""),
        access(
          "policy apply",
          () => run("policy", "apply", "--file", write("policy.json", JSON.stringify(starterPolicy(email, issuer)))),
          "apply-policy",
          "policy"
        ),
        access(
          "bindings adopt",
          async () => {
            // As a policy stored before its bindings named a provider.
            await onRoot(root, (st) => st.sql`DELETE FROM binding_issuers`)
            return run("bindings", "adopt", "--issuer", issuer)
          },
          "adopt-binding-issuer",
          "issuer",
          issuer
        ),
        access("email disable", run("email", "disable"), "disable-email-delivery", "email-delivery", "smtp"),
        access("oidc remove", run("oidc", "remove", "idp"), "remove-registration", "registration", "idp")
      ])
    } finally {
      delete process.env["AUDIT_TEST_CLIENT_SECRET"]
      delete process.env["AUDIT_TEST_SMTP_PASSWORD"]
    }
    expectNoSecrets(root, {
      "OIDC client secret": clientSecret,
      "SMTP password": smtpPassword,
      "an email address": email,
      "an invited address": invited
    })
  }, 60_000)

  test("model, backend and profile commands are audited", async () => {
    const { tmp, root, write } = await scratchRoot()
    const header = "PLANTED_auth_profile_header_value_77c1"
    process.env["AUDIT_TEST_HEADER"] = header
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
    const backend = (command: string, args: Array<string>, event: string, action: string) =>
      step(command, () => args, event, action, "backend", "audit-fake")
    const imported = (
      command: string,
      args: () => Array<string>,
      event: string,
      action: string,
      after?: Step["after"]
    ) => step(command, args, event, action, "model", "audit-import", after)
    try {
      await expectAudited(root, [
        step("models feed use", () => ["models", "feed", "use", "off"], "feed", "use", "feed", ""),
        backend(
          "backends add",
          ["backends", "add", "--file", write("backend.json", definition)],
          "audit.backend-registered",
          "add"
        ),
        imported(
          "models import",
          () => ["models", "import", weights, "--task", "chat", "--id", "audit-import", "--name", "Audit"],
          "imports",
          "import",
          async () => {
            exported = write(
              "definition.json",
              (await runApp(["--root", root, "models", "export", "audit-import"])).out
            )
          }
        ),
        imported(
          "models backend",
          () => ["models", "backend", "audit-import", "--set", "audit-fake"],
          "audit.model-backend-changed",
          "set"
        ),
        imported(
          "models backend",
          () => ["models", "backend", "audit-import", "--auto"],
          "audit.model-backend-changed",
          "reset"
        ),
        imported("models delete", () => ["models", "delete", "audit-import", "--yes"], "imports", "delete"),
        imported("models add-definition", () => ["models", "add-definition", exported], "imports", "add-definition"),
        backend("backends remove", ["backends", "remove", "audit-fake"], "audit.backend-removed", "remove"),
        step(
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
        ),
        step(
          "auth-profiles remove",
          () => ["auth-profiles", "remove", "audit-profile"],
          "auth-profiles",
          "remove",
          "auth-profile",
          "audit-profile"
        ),
        step("models placement", () => ["models", "placement", model, "--reset"], "placement", "clear", "model", model)
      ])
    } finally {
      delete process.env["AUDIT_TEST_HEADER"]
    }
    expectNoSecrets(root, { "an auth profile's header": header })
  }, 60_000)

  test("upgrade's temporary key is audited when made and deleted", async () => {
    const root = await configuredRoot(box.path())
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
      const added = auditLines(root).slice(before)
      expect(added.map((l) => [l.action, l.purpose])).toEqual([
        ["create", "upgrade"],
        ["delete", "upgrade"]
      ])
      expect(added[0]?.targetId).not.toBe("")
      expect(added[0]?.targetId).toBe(added[1]?.targetId ?? "")
    } finally {
      void server.stop(true)
    }
  })

  test("every audited command is driven above", () => {
    const audited = Object.keys(auditClasses).filter((c) => auditClasses[c] === "audited")
    expect(audited.filter((c) => !driven.has(c))).toEqual([])
  })

  // A root whose marker is broken can't be opened, so feed use writes its setting and no audit fields.
  test("feed use with a root that cannot be opened has no audit fields", async () => {
    const dir = await configuredRoot(box.path())
    writeFileSync(join(dir, ".localbase-root.json"), "{", { mode: 0o600 })
    const r = await runApp(["--root", dir, "--json", "models", "feed", "use", "default"])
    expect(r.code).toBe(0)
    expect(r.out).toContain(`"feed"`)
    expect(r.out).not.toContain("auditWritten")
    expect(r.out).not.toContain("auditError")
  })
})
