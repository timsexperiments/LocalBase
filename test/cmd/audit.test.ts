// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { join } from "node:path"
import * as audit from "../../src/audit/audit.ts"
import { createLocalSession } from "../../src/auth/local.ts"
import { createSession } from "../../src/auth/users.ts"
import { starterPolicy } from "../../src/auth/policy.ts"
import type { Command } from "../../src/cli/cli.ts"
import { app } from "../../src/cmd/app.ts"
import { openEnv, storeOf } from "../../src/cmd/env.ts"
import * as root from "../../src/root/root.ts"
import { waitGatewayIdle } from "../../src/upgrade/gateway.ts"
import { wav } from "../fixture.ts"
import { writeMoEGGUF } from "../placement/placementtest.ts"
import { auditLog, type Cli, run, runApp, sandbox } from "./harness.ts"
import { catalogFile } from "./models.ts"

const box = sandbox()

/** Every command that isn't expected to write one audit record of a change when it succeeds. */
const NOT_DRIVEN: Record<string, ReadonlyArray<string>> = {
  read: [
    ...[
      "keys list",
      "status",
      "logs",
      "diagnostics",
      "version",
      "doctor",
      "usage",
      "voices list",
      "auth-profiles list"
    ],
    ...["access show", "access oidc list", "access magic-link list", "access email show", "access policy show"],
    ...["access users list", "access sessions list", "config validate", "config plan", "config show", "secrets status"],
    ...["models catalog", "models recommend", "models list", "models show", "models search", "models inspect"],
    ...["models export", "models feed refresh", "models feed status", "backends list", "backends show"],
    ...["web-search show", "web-search test"]
  ],
  "changes nothing an audit record is for": [
    ...["access email test", "access policy test", "init", "serve", "uninstall", "upgrade check-updates"]
  ],
  "audited by the operation it asks for, or needs a service, a download or a gateway": [
    ...["models install", "models add", "models remove-entry", "models cancel", "connect", "backup", "restore"],
    ...["smoke", "upgrade", "upgrade rollback", "start", "stop", "restart", "models provision"]
  ]
}

const leafCommands = (prefix: string, c: Command<unknown>): Array<string> => [
  ...((c.sub ?? []).length === 0 || c.run !== undefined ? [prefix] : []),
  ...(c.sub ?? []).flatMap((s) => leafCommands(`${prefix} ${s.name}`, s))
]

/** Ids, permission names and settings only: anything else needs a reason to be in an audit record. */
const LOGGED = [
  ...["action", "actor_kind", "actor_id", "target_kind", "target_id", "backend_id", "scopes", "count", "purpose"],
  ...["setting", "value", "forced", "link_id", "session_id", "expires_at"]
]

const driven = new Set<string>()

type Data = Record<string, any>
/** A command, the record it writes ("event action target_kind target_id", the id optional), and what follows. */
type Step = readonly [
  line: string,
  record: string,
  values?: ReadonlyArray<string>,
  after?: (data: Data, attributes: Data) => void
]

const commandOf = (line: string) => {
  const all = [...new Set((app().root.sub ?? []).flatMap((c) => leafCommands(c.name, c)))]
  return all.filter((c) => `${line} `.startsWith(`${c} `)).sort((x, y) => y.length - x.length)[0] ?? ""
}

/** Runs each step and expects exactly one record from it, saying what the step says. */
const expectAudited = async (cli: Cli, steps: ReadonlyArray<Step | (() => Step | Promise<Step>)>) => {
  for (const s of steps) {
    const [line, record, values = [], after] = typeof s === "function" ? await s() : s
    driven.add(commandOf(line))
    const before = cli.audit().length
    const data = await cli.json(line, ...values)
    const added = cli.audit().slice(before)
    const a = added[0]?.attributes ?? {}
    const [event, action, kind, id] = record.split(" ")
    expect({ line, added: added.length, event: added[0]?.eventName, ...a }).toMatchObject({
      ...{ line, added: 1, event: `audit.${event}`, action, actor_kind: "cli", target_kind: kind },
      ...(id === undefined ? {} : { target_id: id })
    })
    expect(Object.keys(a).filter((k) => !LOGGED.includes(k))).toEqual([])
    expect(data).not.toHaveProperty("auditWritten")
    after?.(data, a)
  }
}

/** None of these values is in any of the root's logs. */
const expectNotLogged = (cli: Cli, ...secrets: Array<string>) => {
  const names = readdirSync(join(cli.dir, "logs"))
  expect(names.length).toBeGreaterThan(0)
  for (const name of names)
    for (const secret of secrets)
      expect({ name, secret, held: cli.file(join("logs", name))?.includes(secret) }).toMatchObject({ held: false })
}

/** The root's configuration as config show prints it, with ctxSize changed. */
const changedConfig = async (cli: Cli): Promise<string> => {
  const shown = (await cli.run("config show")).stdout
  const changed = shown.replace(/^ctxSize = .*$/m, "ctxSize = 2049")
  expect(changed).not.toBe(shown)
  return box.write("config.toml", changed)
}

describe("every change is audited", () => {
  test("keys", async () => {
    const cli = await box.root()
    let id = ""
    const secrets: Array<string> = []
    const keep = (data: Data) => void secrets.push(data["secret"])
    await expectAudited(cli, [
      [
        "keys create --name k --scopes models:read",
        "api-key-changed create api-key",
        [],
        (data) => {
          id = data["key"].id
          keep(data)
        }
      ],
      () => [`keys scopes ${id} --scopes models:read,inference:chat`, `api-key-changed set-scopes api-key ${id}`],
      () => [`keys rotate ${id}`, `api-key-changed rotate api-key ${id}`, [], keep],
      () => [`keys revoke ${id}`, `api-key-changed revoke api-key ${id}`]
    ])
    for (const { attributes } of cli.audit().filter((l) => l.eventName === "audit.api-key-changed"))
      expect(attributes["scopes"]).toContain("models:read")

    const { createdKey } = await cli.json("configure --create-key")
    expect(
      cli
        .audit()
        .slice(-2)
        .map((l) => [l.eventName, l.attributes["purpose"]])
    ).toEqual([
      ["audit.config-changed", undefined],
      ["audit.api-key-changed", "initial"]
    ])
    // connect --create-key writes the record keys create would.
    await cli.ok("connect curl --create-key")
    await cli.ok("keys create --name k --scopes inference:chat,models:read")
    const [connect, keys] = cli.audit().slice(-2)
    expect({ ...connect?.attributes, target_id: "" }).toEqual({ ...keys?.attributes, target_id: "" })
    expect(connect?.message).toBe(keys?.message ?? "")
    expectNotLogged(cli, ...secrets, createdKey.secret)
  })

  test("settings, voices and reset", async () => {
    const cli = await box.root()
    const model = "qwen3.5-4b-q4_k_m"
    const noise = wav(5 * 24000, 24000, (i) => ((i * 15838) % 20000) - 10000)
    let voice = ""
    await expectAudited(cli, [
      ["configure --defaults --no-create-key", "config-changed configure configuration "],
      ["speech marking off", "speech-changed off setting speech-marking"],
      ["usage retention 7", "usage-changed set-retention usage "],
      ["usage recording off", "usage-changed set-recording usage "],
      ["usage clear --yes", "usage-changed clear usage "],
      [
        "voices add --consent --name",
        "voices-changed create voice",
        ["PLANTED voice name", box.write("voice.wav", noise)],
        (_, a) => void (voice = a["target_id"])
      ],
      () => [`voices remove ${voice}`, `voices-changed delete voice ${voice}`],
      async () => {
        const sha = "a".repeat(64)
        await cli.store((st) =>
          st.recordObservedPeak({
            ...{ modelId: model, artifactSha256: sha, launchShape: "default" },
            ...{ peakBytes: 2 ** 30, method: "footprint" }
          })
        )
        return [`models forget-peaks ${model}`, `models-changed forget-peaks model ${model}`]
      },
      async () => [
        "config apply --restart never --file",
        "config-changed apply configuration ",
        [await changedConfig(cli)]
      ],
      ["reset --yes", "config-changed reset configuration "]
    ])
    expectNotLogged(cli, "PLANTED voice name")
  })

  test("web search", async () => {
    const cli = await box.root()
    const key = "PLANTED_search_key_3e9b6d2a10"
    box.env({ AUDIT_SEARCH: key })
    const service = box.server(() =>
      Response.json({ results: [{ url: "https://en.wikipedia.org/wiki/Wikipedia", title: "Wikipedia", content: "x" }] })
    )
    await expectAudited(cli, [
      [
        `web-search set --service other --key-env AUDIT_SEARCH --address ${service.url}`,
        "config-changed save web-search "
      ],
      ["web-search off", "config-changed clear web-search "]
    ])
    expectNotLogged(cli, key, service.url)
  })

  test("access", async () => {
    const cli = await box.root()
    const secrets = { AUDIT_OIDC: "PLANTED_oidc_secret_5c1f0a77e2", AUDIT_SMTP: "PLANTED_smtp_password_91ae44d07b" }
    box.env(secrets)
    const email = "planted-person@example.com"
    const invited = "planted-invited@example.com"
    const origin = "--origin https://lb.example"
    const issuer = "https://identity.example"
    let user = ""
    const onUser =
      (command: string, action: string, flags = "") =>
      (): Step => [`access users ${command} --email ${invited} ${flags}`, `access-changed ${action} user ${user}`]
    await expectAudited(cli, [
      [
        `access cloudflare --team-domain team.cloudflareaccess.com --audience aud ${origin}`,
        "access-changed configure-cloudflare provider browser-access"
      ],
      ["access disable", "access-changed disable provider browser-access"],
      [
        `access oidc add --id idp --name P --issuer ${issuer} --client-id c --client-secret-env AUDIT_OIDC ${origin}`,
        "access-changed upsert-oidc registration idp"
      ],
      [
        "access email configure --host smtp.example --port 587 --security starttls --username user --password-env AUDIT_SMTP --from sender@example.com",
        "access-changed configure-email-delivery email-delivery smtp"
      ],
      [
        `access magic-link add --id email --name Email ${origin}`,
        "access-changed upsert-magic-link registration email"
      ],
      ["access magic-link remove email", "access-changed remove-registration registration email"],
      [`access policy starter --email ${email} --issuer ${issuer}`, "access-changed apply-policy policy"],
      [
        `access users invite --email ${invited} --roles admin --issuer ${issuer}`,
        "access-changed invite-user user",
        [],
        (data) => void (user = data["user"].id)
      ],
      () => [`access users roles --email ${invited} --roles`, `access-changed replace-user-roles user ${user}`, [""]],
      onUser("disable", "disable-user"),
      onUser("enable", "enable-user"),
      async () => {
        const at = { issuer, subject: "s", verifiedEmail: invited }
        await cli.store((st) => createSession(st, "idp", at))
        return onUser("sign-out", "sign-out-user")()
      },
      onUser("remove", "remove-user"),
      ["access policy clear", "access-changed clear-policy policy "],
      [
        `access policy apply --file ${box.write("policy.json", JSON.stringify(starterPolicy(email, issuer)))}`,
        "access-changed apply-policy policy"
      ],
      async () => {
        // As a policy stored before its bindings named a provider.
        await cli.store((st) => st.sql`DELETE FROM binding_issuers`)
        return [`access bindings adopt --issuer ${issuer}`, `access-changed adopt-binding-issuer issuer ${issuer}`]
      },
      ["access policy grant member --permissions web:search", "access-changed grant-permissions role"],
      ["access email disable", "access-changed disable-email-delivery email-delivery smtp"],
      ["access oidc remove idp", "access-changed remove-registration registration idp"]
    ])
    expectNotLogged(cli, ...Object.values(secrets), email, invited)
  })

  test("sessions and sign-in links", async () => {
    const cli = await box.root()
    const session = () => cli.store((st) => Effect.map(createLocalSession(st), (s) => s.id))
    const last = (event: string) => {
      const record = cli.audit().at(-1)
      expect(record).toMatchObject({ eventName: `audit.${event}`, attributes: { actor_kind: "cli" } })
      return record?.attributes ?? {}
    }
    for (const c of ["access login-link", "access sessions revoke"]) driven.add(c)
    const shown = await cli.ok("access login-link")
    const issued = last("local-login-issued")
    expect(issued).toMatchObject({ forced: false, link_id: expect.stringMatching(/./) })
    const token = /#(\S+)/.exec(shown)?.[1] ?? ""
    expect(token.length).toBeGreaterThan(20)
    expectNotLogged(cli, token)

    const one = await session()
    await session()
    await cli.ok("access sessions revoke", one)
    expect(last("local-sessions-revoked")).toMatchObject({ session_id: one, count: 1 })
    await cli.ok("access login-link --revoke")
    expect(last("local-sessions-revoked")).toMatchObject({ count: 1 })
    await session()
    await session()
    await cli.ok("access sessions revoke --all")
    expect(last("sessions-revoked")).toMatchObject({ count: 2 })
  })

  test("models, backends and profiles", async () => {
    const cli = await box.root()
    box.env({ AUDIT_HEADER: "PLANTED_auth_profile_header_value_77c1" })
    const fake = box.write("fake-backend", "#!/bin/sh\nexit 1\n")
    chmodSync(fake, 0o700)
    const definition = JSON.stringify({
      ...{ schema: "localbase.backend/v1", id: "audit-fake", name: "Audit fake", engine: "fake" },
      ...{ adapter: "process-openai/v1", tasks: ["chat"], formats: ["gguf"], capabilities: [] },
      architectures: { supported: ["audittest"] },
      platforms: [{ os: process.platform, arch: process.arch, accelerator: "cpu" }],
      launch: {
        ...{ command: fake, args: ["--port", "{port}", "-m", "{model}"], healthPath: "/health" },
        memory: { weightsFactor: 1, overheadGb: 0, assumption: "a test" }
      }
    })
    const weights = box.path("audit-weights-q4_k_m.gguf")
    writeMoEGGUF(weights, 1 << 20)
    const unselected = catalogFile("qwen3-embedding-4b-q4_k_m")
    const model = "qwen3.5-4b-q4_k_m"
    await expectAudited(cli, [
      ["models feed use off", "feed-changed use feed "],
      ["backends add --file", "backend-registered add backend audit-fake", [box.write("b.json", definition)]],
      [
        "models import --task chat --id audit-import --name Audit",
        "imports-changed import model audit-import",
        [weights]
      ],
      ["models backend audit-import --set audit-fake", "model-backend-changed set model audit-import"],
      ["models backend audit-import --auto", "model-backend-changed reset model audit-import"],
      async () => {
        const exported = await cli.ok("models export audit-import")
        await cli.ok("models delete audit-import --yes")
        expect(cli.audit().at(-1)).toMatchObject({
          eventName: "audit.imports-changed",
          attributes: { action: "delete", target_id: "audit-import" }
        })
        driven.add("models delete")
        return [
          "models add-definition",
          "imports-changed add-definition model audit-import",
          [box.write("definition.json", exported)]
        ]
      },
      ["backends remove audit-fake", "backend-removed remove backend audit-fake"],
      [
        "auth-profiles add --id audit-profile --origin https://models.example --header-env X-Planted=AUDIT_HEADER",
        "auth-profiles-changed add auth-profile audit-profile"
      ],
      ["auth-profiles remove audit-profile", "auth-profiles-changed remove auth-profile audit-profile"],
      [`models placement ${model} --reset`, `placement-changed clear model ${model}`],
      async () => {
        await cli.store((st) => st.sql`UPDATE config SET hf_token = 'localbase-sealed:v1:damaged'`)
        return ["secrets forget --yes", "config-changed forget secrets"]
      },
      () => {
        const path = join(cli.dir, "models", "llm", unselected.filename)
        writeFileSync(path, "")
        truncateSync(path, unselected.expectedSizeBytes)
        return [
          "models remove-weights qwen3-embedding-4b-q4_k_m --yes",
          "models-changed remove-weights model qwen3-embedding-4b-q4_k_m"
        ]
      }
    ])
    expectNotLogged(cli, "PLANTED_auth_profile_header_value_77c1")
  })

  test("a new command is driven above or listed with a reason", () => {
    const all = (app().root.sub ?? []).flatMap((c) => leafCommands(c.name, c))
    expect([...driven, ...Object.values(NOT_DRIVEN).flat()].sort()).toEqual([...new Set(all)].sort())
  })
})

// A record that can't be written doesn't stop the command, and doesn't go unmentioned: on stderr, and in the
// result for a program reading --json.
test.each<[string, (logs: string) => void]>([
  [
    "not-a-file",
    (logs) => {
      rmSync(logs, { recursive: true, force: true })
      writeFileSync(logs, "", { mode: 0o600 })
    }
  ],
  [
    "write-failed",
    (logs) => {
      unlinkSync(join(logs, "audit.jsonl"))
      mkdirSync(join(logs, "audit.jsonl"), { mode: 0o700 })
    }
  ]
])("an audit record that cannot be written is mentioned: %s", async (reason, breakIt) => {
  const cli = await box.root()
  const changed = await changedConfig(cli)
  breakIt(join(cli.dir, "logs"))
  for (const line of ["keys create --name k", `config apply --restart never --file ${changed}`]) {
    const r = await cli.run(`--json ${line}`)
    expect({ line, code: r.code }).toEqual({ line, code: 0 })
    expect(r.stderr).toContain(`its audit record could not be written: ${reason} (${join(cli.dir, "logs")})\n`)
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, data: { auditWritten: false, auditError: reason } })
  }
})

test("a target someone else wrote is logged only in the shape of an id", async () => {
  const r = await run(root.init(box.path()))
  const log = audit.make(r, { write: () => undefined })
  await run(log.change("imports", "add-definition", "model", 'x\n{"eventName":"audit.forged-changed"}'))
  expect(auditLog(r.dir).map((l) => [l.eventName, l.attributes["target_id"]])).toEqual([["audit.imports-changed", ""]])
})

test("upgrade's temporary key is audited when made and deleted", async () => {
  const cli = await box.root()
  const gateway = box.server(() => new Response(""))
  await run(
    Effect.scoped(
      Effect.flatMap(openEnv(cli.dir), (e) =>
        Effect.ignore(waitGatewayIdle({ store: storeOf(e), audit: e.audit }, gateway.url, 0, () => {}))
      )
    )
  )
  const [made, deleted, ...more] = cli
    .audit()
    .slice(1)
    .map((l) => l.attributes)
  expect(more).toEqual([])
  expect(made).toMatchObject({ action: "create", purpose: "upgrade", target_id: expect.stringMatching(/./) })
  expect(deleted).toMatchObject({ action: "delete", purpose: "upgrade", target_id: made?.["target_id"] })
})

test("a service command on the default root is refused in a test, and recorded as failed", async () => {
  box.env({ XDG_RUNTIME_DIR: box.path("runtime") })
  const home = join(process.env["HOME"] ?? "", ".local", "share", "local-base")
  expect(home).toStartWith(box.dir)
  for (const [command, said, event] of [
    ["stop", "This stops the installed LocalBase service.", "stopped"],
    ["restart", "This restarts the installed LocalBase service.", "restarted"],
    ["start", "", "started"]
  ] as const) {
    const r = await runApp([command])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain("A test tried to manage the service on the default root")
    expect(r.out).toContain(said)
    const line = readFileSync(join(home, "logs", "audit.jsonl"), "utf8")
      .split("\n")
      .findLast((l) => l.includes(`audit.service-${event}`))
    for (const want of [`"result":"failed"`, `"actor_kind":"cli"`, `"service_id":"`]) expect(line).toContain(want)
  }
})

test("a feed setting on a root that cannot be opened has no audit fields", async () => {
  const cli = await box.root()
  writeFileSync(join(cli.dir, ".localbase-root.json"), "{", { mode: 0o600 })
  const data = await cli.json("models feed use on")
  expect(data).toHaveProperty("feed")
  expect(data).not.toHaveProperty("auditWritten")
})
