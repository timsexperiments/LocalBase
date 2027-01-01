// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What each form asks of the API, and what the page then says: one row a form. */
import { describe, expect, test } from "bun:test"
import { DEFAULT_KEY_SCOPES } from "../../src/auth/auth.ts"
import { CONNECT_PRESETS } from "../../src/web/connect.ts"
import { controller, StepHost } from "../runtime/llmtest.ts"
import { type AppOptions, CHAT_MODEL, chatComputer, computer, expectText, installedRoot, openApp } from "./harness.ts"

interface Case {
  readonly app?: AppOptions
  readonly post: string
  readonly form: Record<string, string | ReadonlyArray<string>>
  /** The API call it makes; undefined for none. */
  readonly sends?: readonly [call: string, body: object]
  readonly status?: number
  readonly says?: ReadonlyArray<string>
  readonly hides?: ReadonlyArray<string>
}

const sendForms = (cases: Record<string, Case>) =>
  test.each(Object.entries(cases))(
    "%s",
    async (_, { app: options, post, form, sends, status = 200, says = [], hides = [] }) => {
      const app = openApp(options)
      const answer = await app.post(post, form)
      const [call] = app.api.changes
      expect(answer.status).toBe(status)
      expectText(answer.body, says)
      for (const text of hides) expect(answer.body).not.toContain(text)
      if (sends === undefined) return expect(app.api.changes).toEqual([])
      expect(`${call?.method} ${call?.path}`).toBe(sends[0])
      expect(call?.json).toMatchObject(sends[1])
    }
  )

const idle = await computer()
const managed = await chatComputer(CHAT_MODEL)

const refusal = (message: string, code = "") => ({ error: { message, code } })

describe("people and access", () => {
  const roles = [{ name: "chat", description: "", permissions: ["inference:chat"] }]
  const policy = { roles, bindings: [], defaultRole: "chat" }
  const friend = { kind: "email", role: "chat", issuer: "https://idp.example", email: "friend@example.com" }
  const policyRevision = "abc123"
  const access = { config: null, policy, policyRevision, roles, users: [] }
  const url = "/_localbase/access-management"
  const app = (reply: object = {}): AppOptions => ({
    as: ["access:read", "access:manage"],
    api: { [`GET ${url}`]: access, [`POST ${url}`]: reply }
  })
  const post = "/app/admin/access"
  const sends = (body: object) => [`POST ${url}`, body] as const
  const oidc = {
    section: "access",
    action: "save-provider",
    provider: "oidc",
    origin: "https://lb.example.com",
    registrationId: "google",
    registrationName: "Google",
    issuer: "https://accounts.google.com",
    clientId: "cid",
    publicClient: "1",
    permissions: ["models:read", "inference:chat"]
  }
  sendForms({
    "inviting without mail delivery asks for none, and shows the link": {
      app: app({ signInUrl: "https://lb.example.com/app/login", emailDelivered: false, user: {} }),
      post,
      form: { section: "people", action: "invite-user", email: "new@example.com", roles: "chat", sendEmail: "1" },
      sends: sends({ action: "invite-user", email: "new@example.com", sendEmail: false }),
      says: ["User invited. Copy the sign-in link.", "https://lb.example.com/app/login</code>"]
    },
    "removing someone lists their keys, each with a way to end it": {
      app: {
        ...app({
          user: {},
          keysLeft: { count: 1, keys: [{ id: "key_1", name: "laptop", prefix: "abc" }], unknownMaker: 2 }
        }),
        as: ["access:read", "access:manage", "keys:read", "keys:manage"]
      },
      post,
      form: { section: "people", action: "remove-user", email: "friend@example.com" },
      sends: sends({ action: "remove-user", email: "friend@example.com" }),
      says: [
        "friend@example.com removed and signed out.",
        "API keys keep working until they are revoked",
        `name="keyId" value="key_1"`,
        "no record of who made them: 2"
      ]
    },
    "someone who may not see keys is told how many are left": {
      app: app({ user: {}, keysLeft: { count: 3, unknownMaker: 0 } }),
      post,
      form: { section: "people", action: "remove-user", email: "friend@example.com" },
      sends: sends({ action: "remove-user" }),
      says: ["friend@example.com left 3 working."]
    },
    "revoking one of them shows the rest": {
      app: {
        ...app(),
        as: ["access:read", "access:manage", "keys:read", "keys:manage"],
        api: {
          [`GET ${url}`]: access,
          "GET /_localbase/api-keys": {
            keys: [
              { id: "key_1", name: "gone", revokedAt: "x" },
              { id: "key_2", name: "still theirs" },
              { id: "key_3", name: "of someone else" }
            ]
          },
          "POST /_localbase/api-keys": { key: { id: "key_1" } }
        }
      },
      post: "/app/admin/keys",
      form: {
        section: "people",
        action: "revoke",
        keyId: "key_1",
        email: "friend@example.com",
        left: ["key_1", "key_2"]
      },
      sends: ["POST /_localbase/api-keys", { action: "revoke", keyId: "key_1" }],
      says: ["API key revoked.", "Revoke still theirs"]
    },
    "signing someone out": {
      app: app({ sessionsEnded: 2 }),
      post,
      form: { section: "people", action: "sign-out-user", email: "friend@example.com" },
      sends: sends({ action: "sign-out-user", email: "friend@example.com" }),
      says: ["friend@example.com signed out. Sessions ended: 2."]
    },
    "unticking every role sends none": {
      app: app(),
      post,
      form: { section: "people", action: "replace-user-roles", email: "friend@example.com" },
      sends: sends({ action: "replace-user-roles", roles: [] })
    },
    "a new role keeps only real permissions, and the revision it was made from": {
      app: app(),
      post,
      form: { section: "people", action: "create-role", name: "viewer", permissions: ["models:read", "bogus"] },
      sends: sends({
        action: "apply-policy",
        expectedPolicyRevision: policyRevision,
        policy: { roles: [{ name: "chat" }, { name: "viewer", permissions: ["models:read"] }] }
      })
    },
    "saving a role changes that role alone": {
      app: { ...app(), api: { [`GET ${url}`]: { ...access, policy: { ...policy, bindings: [friend] } } } },
      post,
      form: { section: "people", action: "save-role", name: "chat", permissions: ["models:read"] },
      sends: sends({
        expectedPolicyRevision: policyRevision,
        policy: { roles: [{ name: "chat", permissions: ["models:read"] }], bindings: [friend], defaultRole: "chat" }
      })
    },
    "a policy written by hand": {
      app: app(),
      post,
      form: { section: "access", action: "apply-policy", policy: JSON.stringify(policy), revision: policyRevision },
      sends: sends({ action: "apply-policy", expectedPolicyRevision: policyRevision, policy })
    },
    "no default role is null": {
      app: app(),
      post,
      form: { section: "people", action: "default-role", name: "" },
      sends: sends({ policy: { defaultRole: null } })
    },
    "saving a role that is gone says so": {
      app: app(),
      post,
      form: { section: "people", action: "save-role", name: "ghost", description: "x" },
      says: ["No role named ghost."]
    },
    "a public client": {
      app: app(),
      post,
      form: oidc,
      sends: sends({
        action: "upsert-oidc",
        registration: { id: "google", clientId: "cid", clientAuthentication: { kind: "none" } },
        permissions: ["inference:chat", "models:read"]
      })
    },
    "a policy that is not JSON": {
      app: app(),
      post,
      form: { section: "access", action: "apply-policy", policy: "{nope" },
      says: ["The policy is not valid JSON.", `id="policy" open`]
    },
    "a sign-in the API refuses, with its form still open": {
      app: app([400, refusal("No such issuer.")]),
      post,
      form: oidc,
      sends: sends({ action: "upsert-oidc" }),
      says: ["No such issuer.", "data-provider-form"]
    },
    "clearing the policy": {
      app: app(),
      post,
      form: { section: "access", action: "clear-policy", revision: policyRevision },
      sends: sends({ action: "clear-policy", expectedPolicyRevision: policyRevision })
    },
    "the API's refusal is shown, escaped": {
      app: app([409, refusal("That would <lock> you out.")]),
      post,
      form: { section: "people", action: "disable-user", email: "owner@example.com" },
      sends: sends({ action: "disable-user" }),
      says: [`role="alert">That would &lt;lock&gt; you out.`]
    }
  })

  test("the starter policy makes only the person asking an admin, and has no default role", async () => {
    const owner = {
      kind: "browser-session" as const,
      id: "o",
      name: "",
      permissions: ["access:read", "access:manage"],
      identity: { issuer: "https://accounts.example.org", subject: "o", verifiedEmail: "owner@example.org" }
    }
    const { api, post: send } = openApp({ ...app(), as: owner })
    await send(post, { action: "starter-policy" })
    const policy = api.sent[0]?.policy as { bindings: Array<object>; defaultRole: unknown }
    expect(policy.defaultRole).toBeNull()
    expect(policy.bindings).toHaveLength(1)
    expect(policy.bindings[0]).toMatchObject({ email: "owner@example.org", role: "admin" })
  })
})

describe("keys", () => {
  const create = "POST /_localbase/api-keys"
  const app: AppOptions = {
    ...managed,
    as: ["models:read", "keys:read", "keys:manage"],
    api: { [create]: { key: { id: "key_1" }, secret: "lb_x" } }
  }
  sendForms({
    "a key that expires": {
      app,
      post: "/app/admin/keys",
      form: { action: "create", name: "ci", expiresDays: "30", scopes: "models:read" },
      sends: [create, { action: "create", name: "ci", expiresDays: 30, scopes: ["models:read"] }]
    },
    "a key for part of a day": {
      app,
      post: "/app/admin/keys",
      form: { action: "create", name: "x", expiresDays: "1.5" },
      says: ["whole number of days"]
    },
    ...Object.fromEntries(
      CONNECT_PRESETS.map((preset) => [
        `an app's key for ${preset.ID}`,
        {
          app,
          post: "/app/connect/key",
          form: { preset: preset.ID, name: "My editor" },
          sends: [create, { action: "create", name: "My editor", scopes: [...preset.Scopes] }]
        } satisfies Case
      ])
    ),
    "a key named after its app": {
      app,
      post: "/app/connect/key",
      form: { preset: "chat", client: "zed", name: " " },
      sends: [create, { name: "Zed" }],
      says: ["Key: Zed", `data-client="zed" open`]
    },
    "a key for no app in particular": {
      app,
      post: "/app/connect/key",
      form: { preset: "chat", client: "" },
      sends: [create, { name: "Connected app (chat)" }]
    },
    "an app's key for a preset there isn't": {
      app,
      post: "/app/connect/key",
      form: { preset: "everything" },
      status: 400
    },
    "an app's key the API refuses": {
      app: { ...app, api: { [create]: [400, refusal("The name is too long.")] } },
      post: "/app/connect/key",
      form: { preset: "chat" },
      sends: [create, {}],
      says: ["The name is too long."]
    }
  })

  test("no preset asks for more than a key may have", () => {
    for (const { Scopes } of CONNECT_PRESETS) expect(DEFAULT_KEY_SCOPES).toEqual(expect.arrayContaining([...Scopes]))
  })
})

describe("settings", () => {
  const TOKEN = "POST /_localbase/hf-token"
  const post = "/app/settings/hf-token"
  const SEARCH = "POST /_localbase/web-search"
  const typed = {
    ...{ service: "other", address: "https://a.test/s", method: "json", query_field: "q", key_in: "header" },
    ...{ key_name: "", results_at: "", url_field: "", title_field: "", text_field: "", per_day: "50" }
  }
  const saved = {
    ...{ ...typed, results_at: "web.items", url_field: "link", per_day: 50, has_key: true, sent_today: 7 },
    ...{ results: 1, found: [{ title: "Ferry <b>times", url: "https://ferry.test/", snippet: "Hourly" }] }
  }
  const [OPEN, CLOSED] = [`<details class="reasoning" open>`, `<details class="reasoning">`]
  const change = "POST /_localbase/usage"
  const usage = "/app/usage/change"
  sendForms({
    "a token, trimmed": {
      app: {
        api: {
          [TOKEN]: { configured: true, source: "saved", check: { state: "valid", name: "someone", role: "read" } }
        }
      },
      post,
      form: { action: "save", token: "  hf_abcdefgh " },
      sends: [TOKEN, { action: "save", token: "hf_abcdefgh" }],
      says: ["Hugging Face accepted the token for someone (read access)."]
    },
    "an empty token": { post, form: { action: "save", token: " " }, says: ["Enter a token to save."] },
    "a token Hugging Face refuses": {
      app: { api: { [TOKEN]: [400, refusal("Not saved.")] } },
      post,
      form: { action: "save", token: "hf_x" },
      sends: [TOKEN, {}],
      says: [`role="alert">Not saved.`]
    },
    "an unknown token action": { post, form: { action: "drop" }, status: 400 },
    "a search service": {
      app: {
        api: {
          [SEARCH]: { address: "http://searx.test" },
          "GET /_localbase/web-search": { address: "http://searx.test" }
        }
      },
      post: "/app/settings/web-search",
      form: { action: "save", address: " http://searx.test " },
      sends: [SEARCH, { action: "save", address: "http://searx.test" }],
      says: ["Saved. People who may search", "Turn off", `value="http://searx.test"`]
    },
    "a search service whose first setup lets roles search": {
      app: { api: { [SEARCH]: { address: "http://searx.test", roles: ["Owner", "Family"] } } },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, { action: "save", address: "http://searx.test" }],
      says: ["These roles may now search the web: Owner, Family."]
    },
    "a search service saved by someone who doesn't manage access": {
      app: { api: { [SEARCH]: { address: "http://searx.test", waiting: true } } },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, { action: "save", address: "http://searx.test" }],
      says: ["Someone who manages access must"]
    },
    "a search service that no role may use, saved by who can't change that here": {
      app: {
        as: ["models:read", "system:manage", "access:read", "access:manage"],
        api: {
          [SEARCH]: { address: "http://searx.test", nobody: "roles", command: "local-base access policy grant admin" }
        }
      },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, {}],
      says: [
        "no role may search the web yet",
        "run this on the computer",
        "local-base access policy grant admin</code>"
      ]
    },
    "a search service that no role may use, saved by who can": {
      app: { api: { [SEARCH]: { address: "http://searx.test", nobody: "roles", command: "unneeded" } } },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, {}],
      says: ["In Admin, open a role and tick “Search the web in Chat”."]
    },
    "a search service that no role may use, saved by who doesn't manage access": {
      app: { as: ["models:read", "system:manage"], api: { [SEARCH]: { address: "x", nobody: "roles" } } },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, {}],
      says: ["Someone who manages access can allow it in Admin."]
    },
    "a search service that nobody who signs in may use": {
      app: { as: ["models:read", "system:manage"], api: { [SEARCH]: { address: "x", nobody: "sign-in" } } },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, {}],
      says: ["with web:search added to --permissions"]
    },
    "a search service that others may use": {
      app: { as: ["models:read", "system:manage"], api: { [SEARCH]: { address: "x" } } },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, {}],
      says: ["your account may not"]
    },
    "a test of a search service": {
      app: { api: { [SEARCH]: { results: 1 }, "GET /_localbase/web-search": { address: null } } },
      post: "/app/settings/web-search",
      form: { action: "test", address: "http://searx.test" },
      sends: [SEARCH, { action: "test", address: "http://searx.test" }],
      says: ["It works: 1 result for", `value="http://searx.test"`, ">Off<"]
    },
    "a test that finds nothing, which is no success": {
      app: { api: { [SEARCH]: { service: "searxng", results: 0, found: [] } } },
      post: "/app/settings/web-search",
      form: { action: "test", address: "http://searx.test" },
      sends: [SEARCH, { service: "searxng" }],
      says: [`role="alert">The search service answers, but it found nothing`],
      hides: ["It works", `role="status"`]
    },
    "a search service without JSON": {
      app: { api: { [SEARCH]: [502, refusal("Its JSON format is off.")] } },
      post: "/app/settings/web-search",
      form: { action: "save", address: "http://searx.test" },
      sends: [SEARCH, {}],
      says: [`role="alert">Its JSON format is off.`, `value="http://searx.test"`]
    },
    "another search service, whose key isn't shown again": {
      app: { api: { [SEARCH]: saved, "GET /_localbase/web-search": saved } },
      post: "/app/settings/web-search",
      form: { action: "save", ...typed, key: " planted-key " },
      sends: [SEARCH, { action: "save", ...typed, per_day: 50, key: "planted-key" }],
      says: [
        "Saved.",
        "First results",
        "Ferry &lt;b&gt;times",
        "Leave empty to keep it",
        "Sent today: 7",
        "your account there"
      ],
      hides: ["planted-key", "hx-preserve"]
    },
    "a test of another search service, which shows what was worked out": {
      app: { api: { [SEARCH]: saved, "GET /_localbase/web-search": { address: null } } },
      post: "/app/settings/web-search",
      form: { action: "test", ...typed, key: "planted-key" },
      sends: [SEARCH, { action: "test", key: "planted-key", results_at: "" }],
      says: [`name="results_at" value="web.items"`, `value="50"`, "hx-preserve", ">Off<", CLOSED],
      hides: ["planted-key"]
    },
    "a test whose results lack something, which leaves how it asks and answers open": {
      app: {
        api: { [SEARCH]: { ...saved, found: [{ title: "ferry.test", url: "https://ferry.test/", snippet: "Hourly" }] } }
      },
      post: "/app/settings/web-search",
      form: { action: "test", ...typed },
      sends: [SEARCH, {}],
      says: ["It works", OPEN]
    },
    "another search service that gives no public page": {
      app: { api: { [SEARCH]: { ...saved, results: 0, found: [] }, "GET /_localbase/web-search": saved } },
      post: "/app/settings/web-search",
      form: { action: "save", ...typed },
      sends: [SEARCH, {}],
      says: ["Saved.", `role="alert">The search service answers, but no public web page`, OPEN],
      hides: ["It works"]
    },
    "an emptied limit a day, which stays as it was": {
      app: { api: { [SEARCH]: [502, refusal("No.")], "GET /_localbase/web-search": saved } },
      post: "/app/settings/web-search",
      form: { action: "save", ...typed, per_day: " " },
      sends: [SEARCH, expect.not.objectContaining({ per_day: expect.anything() })],
      says: [`name="per_day" min="0" max="1000000" value="50"`]
    },
    "no limit a day, asked for": {
      app: { api: { [SEARCH]: saved } },
      post: "/app/settings/web-search",
      form: { action: "save", ...typed, per_day: "0" },
      sends: [SEARCH, { per_day: 0 }]
    },
    "a limit a day that is no number, which is kept as it was typed": {
      post: "/app/settings/web-search",
      form: { action: "save", ...typed, per_day: "1e3", key: "planted-key" },
      says: [`role="alert">Give the searches a day in digits`, `value="1e3"`, "hx-preserve"],
      hides: ["planted-key"]
    },
    "a search service whose settings can't be read": {
      app: { api: { "GET /_localbase/web-search": { address: "https://a.test/s", service: null } } },
      post: "/app/settings/web-search",
      form: { action: "choose", service: "other" },
      says: [">Not working<", `role="alert">The saved settings`, `value="https://a.test/s"`, "Turn off"],
      hides: [">On<", "SearXNG address"]
    },
    "another search service that fails keeps what was typed but the key": {
      app: { api: { [SEARCH]: [502, refusal("It refused the key (401).")] } },
      post: "/app/settings/web-search",
      form: { action: "save", ...typed, query_field: "words", key: "planted-key" },
      sends: [SEARCH, {}],
      says: [`role="alert">It refused the key (401).`, `name="query_field" value="words"`, "hx-preserve"],
      hides: ["planted-key"]
    },
    "a key typed for a service that wanted none so far": {
      app: { api: { [SEARCH]: saved } },
      post: "/app/settings/web-search",
      form: { action: "save", ...typed, key_in: "none", key: "planted-key" },
      sends: [SEARCH, { key_in: "header" }]
    },
    "choosing another search service, which asks nobody": {
      post: "/app/settings/web-search",
      form: { action: "choose", service: "kagi" },
      says: [
        `value="https://kagi.com/api/v1/search"`,
        `name="results_at" value="data.search"`,
        "ties them to your account",
        // The next choice sends no key that was typed for this one.
        `hx-params="service,action"`
      ]
    },
    "an unknown web search action": { post: "/app/settings/web-search", form: { action: "drop" }, status: 400 },
    "the update check": {
      post: "/app/settings/update-check",
      form: { enabled: "on" },
      sends: ["POST /_localbase/update", { action: "set-check", enabled: true }]
    },
    "a context size for every model": {
      app: idle,
      post: "/app/settings/context-size",
      form: { size: "32768" },
      sends: ["PUT /_localbase/context-size", { contextSize: 32768 }],
      says: ["applies the next time"]
    },
    "an automatic context size": {
      app: idle,
      post: "/app/settings/context-size",
      form: { size: "auto" },
      sends: ["PUT /_localbase/context-size", { contextSize: null }]
    },
    "no context size": { post: "/app/settings/context-size", form: { size: "big" }, status: 400 },
    "the computer's name, trimmed": {
      app: { api: { "PUT ": { name: "Attic Mac", nameSource: "setting" } } },
      post: "/app/settings/computer-name",
      form: { name: " Attic Mac ", action: "save" },
      sends: ["PUT /_localbase/computer-name", { name: "Attic Mac" }],
      says: ["Saved."]
    },
    "the computer's own name again": {
      post: "/app/settings/computer-name",
      form: { name: "Attic Mac", action: "reset" },
      sends: ["PUT /_localbase/computer-name", { name: "" }]
    },
    "clearing usage": { post: usage, form: { action: "clear" }, sends: [change, { action: "clear" }] },
    "keeping usage for a week": {
      post: usage,
      form: { action: "retention", days: "7" },
      sends: [change, { action: "set-retention", days: 7 }]
    },
    "keeping usage for no number of days": {
      post: usage,
      form: { action: "retention", days: "soon" },
      says: ["whole number"]
    },
    "turning usage off": {
      post: usage,
      form: { action: "recording", enabled: "off" },
      sends: [change, { action: "set-recording", enabled: false }]
    },
    "an unknown usage action": { post: usage, form: { action: "nope" }, status: 400 },
    "a usage change the API refuses": {
      app: { api: { [change]: [403, refusal("Not yours.")] } },
      post: usage,
      form: { action: "clear" },
      sends: [change, {}],
      says: ["Not yours."]
    }
  })
})

describe("models", () => {
  const UNLOAD = `POST /_localbase/models/${CHAT_MODEL}/unload`
  const unloading = (reply: object, says: string): Case => ({
    app: { ...idle, api: { [UNLOAD]: reply } },
    post: `/app/models/unload/${CHAT_MODEL}`,
    form: {},
    sends: [UNLOAD, {}],
    says: [says]
  })
  const DISCOVERY = "POST /_localbase/model-discovery"
  const discovering = (
    reply: object,
    post: string,
    form: Record<string, string>,
    sends: object,
    ...says: Array<string>
  ) => ({
    app: { ...idle, api: { [DISCOVERY]: reply } },
    post: `/app/models/get/${post}`,
    form,
    sends: [DISCOVERY, sends] as const,
    says
  })
  const only = {
    path: "only.gguf",
    sizeBytes: 5,
    partCount: 1,
    quant: null,
    modelId: "only",
    existing: null,
    fit: null
  }
  const preview = { preview: { kind: "llm", defaultPath: null, choices: [only] } }
  const added = (state: string, detail?: string) => ({
    modelId: "good-q4",
    displayName: "Good Model",
    replaced: false,
    operation: { state, detail }
  })
  const file = { repo: "org/Good", selector: "q4.gguf", install: "1" }
  const installed = { modelId: "rec", displayName: "Recipe Model", operation: { state: "running" } }
  const placement = `/_localbase/models/${CHAT_MODEL}/placement`
  const place = (form: Record<string, string>, sends: Case["sends"]): Case => ({
    app: idle,
    post: `/app/models/placement/${CHAT_MODEL}`,
    form,
    ...(sends === undefined ? {} : { sends })
  })
  sendForms({
    "unloading frees memory": unloading(
      { unloaded: true, memoryFreedBytes: 4_200_000_000 },
      "Freed 3.9 GiB. Its files stay installed."
    ),
    "unloading a busy model": unloading(
      [409, { error: { code: "model_busy", in_flight: 2, message: "busy" } }],
      "It’s busy with 2 requests. Try again when they finish."
    ),
    "unloading a model that isn't loaded": unloading(
      [404, refusal("x", "model_not_loaded")],
      "It was already out of memory."
    ),
    "unloading without the permission": unloading([403, refusal("Missing models:manage.", "forbidden")], "Missing"),
    "previewing a repository": discovering(
      preview,
      "preview",
      { repo: "org/Other", card: "hit-4" },
      { action: "preview", repo: "org/Other" },
      `id="hit-4-files"`,
      "Memory fit is unknown.",
      `value="only.gguf" data-choice="hit-4-f0" data-size="1 KB" data-room="" checked`
    ),
    "previewing into a card with a hostile id": discovering(
      preview,
      "preview",
      { repo: "org/Other", card: `x" onclick="` },
      {},
      `id="card-files"`
    ),
    "adding and installing a file": discovering(
      added("running"),
      "add",
      file,
      { action: "add", repo: "org/Good", selector: "q4.gguf", install: true },
      "Added Good Model (good-q4); installing now."
    ),
    "adding a file whose install fails": discovering(
      added("failed", "disk full"),
      "add",
      file,
      {},
      "Added, but the install did not start: disk full"
    ),
    "getting a file from its row": discovering(
      added("running"),
      "add",
      { ...file, card: "hit-0" },
      { action: "add", repo: "org/Good", selector: "q4.gguf", install: true },
      `href="/app/welcome/getting?model=good-q4"`
    ),
    "getting a file from its row when that fails": discovering(
      added("failed", "disk full"),
      "add",
      { ...file, card: "hit-0" },
      {},
      "did not start: disk full",
      "Try again"
    ),
    "adding no file": {
      app: idle,
      post: "/app/models/get/add",
      form: { repo: "org/x" },
      says: ["Choose a file to add."]
    },
    "installing from the catalog": discovering(
      installed,
      "recipe",
      { modelId: "rec" },
      { action: "install-recipe", modelId: "rec" },
      "Installing Recipe Model (rec)."
    ),
    "a placement": place(
      {
        action: "save",
        mode: "custom",
        gpu_layers: "10",
        cpu_moe_layers: ""
      },
      [`PUT ${placement}`, { mode: "custom", gpuLayers: 10 }]
    ),
    "the automatic placement again": place({ action: "reset" }, [`DELETE ${placement}`, {}])
  })

  test("a placement leaves out what wasn't changed", async () => {
    const app = openApp(idle)
    const form = { action: "save", mode: "auto", cpu_moe_layers: "" }
    await app.post(`/app/models/placement/${CHAT_MODEL}`, form)
    expect(Object.keys(app.api.sent[0]!)).toEqual(["mode"])
  })
})

describe("voices", () => {
  const voice = "voice-0123456789ab"
  sendForms({
    "a new name": {
      post: `/app/voices/${voice}/rename`,
      form: { name: "Narrator" },
      sends: [`PATCH /_localbase/voices/${voice}`, { name: "Narrator" }]
    },
    "deleting one": {
      post: `/app/voices/${voice}/delete`,
      form: {},
      sends: [`DELETE /_localbase/voices/${voice}`, {}]
    }
  })
})

describe("first run", () => {
  const get = "/app/welcome/get"

  test("an installed model is turned on, on any gateway", async () => {
    const rootDir = installedRoot(idle.catalog, CHAT_MODEL)
    for (const enabled of [true, false]) {
      let on = enabled
      const app = openApp({
        ...idle,
        rootDir,
        api: {
          "POST ": ({ json }) => {
            if (json.action === "enable") on = true
            return on ? { state: "complete" } : [409, refusal("Enable the model before activating it.", "conflict")]
          }
        }
      })
      const answer = await app.post(get, { modelId: CHAT_MODEL })
      expect(app.api.sent.map((s) => s.action)).toEqual(enabled ? ["activate"] : ["activate", "enable", "activate"])
      expect(answer.headers.get("HX-Redirect")).toBe("/app/chat?ready=1")
    }
  })

  class SmallMac extends StepHost {
    readonly reportsPressure = true
    override topology = () => ({ unified: true, systemCapacity: 8 * 2 ** 30, gpuWorkingSetBytes: 0 })
  }
  const four = new StepHost(2)
  four.topology = () => ({ unified: true, systemCapacity: 4 * 2 ** 30, gpuWorkingSetBytes: 0 })
  test.each([
    ["is too big by a guess", four, "By a guess from its size"],
    ["is unlikely to load", new SmallMac(4), "It needs nearly all of this computer’s memory."]
  ])("a model that %s is got only past a warning that names it", async (_, host, says) => {
    const app = openApp({ catalog: idle.catalog, memory: controller(host) })
    const warning = await app.post(get, { modelId: CHAT_MODEL, anyway: "another-model" })
    expectText(warning.body, [`name="anyway" value="${CHAT_MODEL}"`, says])
    expect(app.api.changes).toEqual([])
    const accepted = await app.post(get, { modelId: CHAT_MODEL, anyway: CHAT_MODEL })
    expect(app.api.changes).toHaveLength(1)
    expect(accepted.headers.get("HX-Redirect")).toContain("/app/welcome/getting")
  })

  test.each([
    [{ state: "running" }, "/app/welcome/getting?model="],
    [{ state: "failed", detail: "No room." }, `role="alert">No room.`],
    [[409, refusal("Something else is installing.")] as const, `role="alert">Something else is installing.`]
  ])("getting a model from the catalog answers %j", async (reply, says) => {
    const app = openApp({ catalog: idle.catalog, api: { "POST /_localbase/model-management": reply } })
    const answer = await app.post("/app/models/get/install", { modelId: CHAT_MODEL })
    expect(app.api.changes.map(({ json }) => json)).toEqual([{ modelId: CHAT_MODEL, action: "install" }])
    expectText(answer.body, [says])
  })

  test("getting a model from the catalog asks first when it is unlikely to load", async () => {
    const app = openApp({ catalog: idle.catalog, memory: controller(new SmallMac(4)) })
    const install = (form = {}) => app.post("/app/models/get/install", { modelId: CHAT_MODEL, ...form })
    expectText((await install()).body, [
      `data-open-sheet="may-${CHAT_MODEL}"`,
      `name="anyway" value="${CHAT_MODEL}"`,
      "It needs nearly all of this computer’s memory."
    ])
    expect(app.api.changes).toEqual([])
    await install({ anyway: CHAT_MODEL })
    expect(app.api.changes).toHaveLength(1)
  })

  test("installing a recipe asks first when the model is unlikely to load", async () => {
    const reply = { modelId: CHAT_MODEL, displayName: "Recipe Model", operation: { state: "running" } }
    const opened = (host: StepHost) =>
      openApp({ catalog: idle.catalog, memory: controller(host), api: { "POST /_localbase/model-discovery": reply } })
    const app = opened(new SmallMac(4))
    const install = (form = {}) => app.post("/app/models/get/recipe", { modelId: CHAT_MODEL, ...form })
    expectText((await install({ anyway: "another-model" })).body, [
      `name="anyway" value="${CHAT_MODEL}"`,
      "It needs nearly all of this computer’s memory.",
      "Download anyway"
    ])
    expect(app.api.changes).toEqual([])
    expectText((await install({ anyway: CHAT_MODEL })).body, ["Installing Recipe Model"])
    expect(app.api.changes).toHaveLength(1)
    const tooSmall = new StepHost(2)
    tooSmall.topology = () => ({ unified: true, systemCapacity: 4 * 2 ** 30, gpuWorkingSetBytes: 0 })
    const never = async (demandSource: string) => {
      const app = opened(tooSmall)
      const refusal = { code: "insufficient_memory", permanent: true }
      app.api.replies[`GET /_localbase/models/${CHAT_MODEL}/admission`] = { admitted: false, refusal, demandSource }
      return (await app.post("/app/models/get/recipe", { modelId: CHAT_MODEL })).body
    }
    const won = ["It is too big for this computer.", "it won’t load on this computer"]
    expectText(await never("derived"), won, ["may not load"])
    expectText(await never("estimated"), ["By a guess from its size", "may not load"], won)
    const roomy = opened(new StepHost(50))
    expectText((await roomy.post("/app/models/get/recipe", { modelId: CHAT_MODEL })).body, ["Installing Recipe Model"])
  })

  const manage = "/_localbase/model-management"

  test("removing a model opens the Library, or says why it couldn't", async () => {
    const app = openApp({ ...idle, api: { [`POST ${manage}`]: { state: "complete", freedBytes: 5e9 } } })
    const remove = () => app.post(`/app/models/remove/${CHAT_MODEL}`)
    expect((await remove()).headers.get("HX-Redirect")).toBe("/app/models?freed=5000000000")
    expect(app.api.sent).toEqual([{ modelId: CHAT_MODEL, action: "remove" }])
    app.api.replies = { [`POST ${manage}`]: [409, refusal("It is working on <b>something</b>.", "model_busy")] }
    const refused = await remove()
    expect(refused.headers.get("HX-Redirect")).toBeNull()
    expectText(refused.body, [`role="alert">It is working on &lt;b&gt;something`])
  })

  test("a download can be cancelled, resumed and discarded", async () => {
    const halfway = await computer({ partial: [CHAT_MODEL] })
    const state = (state: string) => ({ models: [{ id: CHAT_MODEL, operation: { action: "install", state } }] })
    const app = openApp({
      ...halfway,
      api: { [`GET ${manage}`]: state("cancelled"), [`POST ${manage}`]: { state: "x" } }
    })
    const act = (action: string, form = {}) =>
      app.post("/app/models/download", { modelId: CHAT_MODEL, action, ...form })
    expectText((await act("cancel")).body, [`value="resume"`], ["every 2s"])
    app.api.replies[`GET ${manage}`] = state("running")
    expectText((await act("resume")).body, [`value="cancel"`, "every 2s"])
    app.api.replies[`GET ${manage}`] = state("cancelled")
    expectText((await act("cancel", { from: "getting" })).body, ["Download cancelled", "Resume"], ["every 1s"])
    expect((await act("discard", { from: "getting" })).headers.get("HX-Redirect")).toBe("/app/models/get")
    expect(app.api.sent.map((s) => s.action)).toEqual(["cancel", "install", "cancel", "remove"])
    expect((await act("uninstall")).status).toBe(404)
  })

  test("discarding never removes a model whose download finished meanwhile", async () => {
    const app = openApp(await computer({ installed: [CHAT_MODEL] }))
    const answer = await app.post("/app/models/download", { modelId: CHAT_MODEL, action: "discard" })
    expect(answer.headers.get("HX-Refresh")).toBe("true")
    expect(app.api.changes).toEqual([])
  })

  test("a model from the catalog leads back to the catalog, not to a first chat", async () => {
    const models = [{ id: CHAT_MODEL, operation: { action: "install", state: "running" } }]
    const app = openApp({
      catalog: idle.catalog,
      api: { "/_localbase/model-management": { state: "running", models } }
    })
    const progress = () => app.get(`/app/welcome/progress?model=${CHAT_MODEL}`, { "HX-Request": "true" })
    expectText((await progress()).body, ["your Library"], ["moves to Chat"])
    await app.post(get, { modelId: CHAT_MODEL, anyway: CHAT_MODEL })
    expectText((await progress()).body, ["moves to Chat"], ["your Library"])
  })

  test("another site's link never finishes an install; the person's own poll does", async () => {
    const state = { state: "complete", models: [{ id: CHAT_MODEL, installed: true }] }
    const app = openApp({ catalog: idle.catalog, api: { "/_localbase/model-management": state } })
    const poll = (page: string, headers = {}) =>
      app.get(`/app/welcome/${page}?model=${CHAT_MODEL}`, { "HX-Request": "true", ...headers })
    for (const page of ["getting", "progress"]) {
      const answer = await poll(page, { "Sec-Fetch-Site": "cross-site" })
      expect(answer.headers.get(page === "getting" ? "Location" : "HX-Redirect")).toBe("/app/models")
    }
    expect(app.api.changes).toEqual([])
    await app.post(get, { modelId: CHAT_MODEL, anyway: CHAT_MODEL })
    expect((await poll("progress")).headers.get("HX-Redirect")).toBe("/app/chat?ready=1")
    expect(app.api.sent.map((s) => s.action)).toEqual(["install", "activate"])
  })
})

describe("tools", () => {
  const LIST = "GET /_localbase/tools"
  const ADD = "POST /_localbase/tools"
  const id = "0b6f7c1e-93a5-4b0e-8d55-0123456789ab"
  const server = {
    id,
    name: "Notes",
    address: "https://notes.test/mcp",
    has_secret: true,
    tools: [{ name: "add", digest: "d1", on: true }]
  }
  const listed = { servers: [server], own_network: false }
  const typed = { name: " Notes ", address: " https://notes.test/mcp ", secret: "tok-1", header: "" }
  sendForms({
    "a server that answers": {
      app: { api: { [ADD]: server, [LIST]: listed } },
      post: "/app/tools",
      form: typed,
      sends: [
        ADD,
        { name: "Notes", address: "https://notes.test/mcp", own_network: false, header: "", secret: "tok-1" }
      ],
      says: ["Added Notes. It offers 1 tool.", "Tools of Notes"]
    },
    "another name keeps the secret": {
      app: { api: { [`PATCH /_localbase/tools/${id}`]: server, [LIST]: listed } },
      post: `/app/tools/${id}/edit`,
      form: { ...typed, secret: "" },
      sends: [`PATCH /_localbase/tools/${id}`, { name: "Notes" }],
      says: ["Saved Notes."]
    },
    "a tool turned off": {
      app: { api: { [`PATCH /_localbase/tools/${id}/tool`]: {}, [LIST]: listed } },
      post: `/app/tools/${id}/tool`,
      form: { tool: "add", digest: "d1" },
      sends: [`PATCH /_localbase/tools/${id}/tool`, { tool: "add", digest: "d1", on: false }]
    },
    "a tool that must ask again": {
      app: { api: { [`PATCH /_localbase/tools/${id}/tool`]: {}, [LIST]: listed } },
      post: `/app/tools/${id}/tool`,
      form: { tool: "add", digest: "d1", ask: "on" },
      sends: [`PATCH /_localbase/tools/${id}/tool`, { tool: "add", digest: "d1", always: false }],
      says: ["It asks before each use again."]
    },
    "a server that is removed": {
      app: { api: { [`DELETE /_localbase/tools/${id}`]: {}, [LIST]: { ...listed, servers: [] } } },
      post: `/app/tools/${id}/remove`,
      form: {},
      sends: [`DELETE /_localbase/tools/${id}`, {}],
      says: ["Removed the server and its secret.", "No tools yet"]
    },
    "a server that no longer answers": {
      app: { api: { [`POST /_localbase/tools/${id}/refresh`]: [502, refusal("It didn’t answer.")], [LIST]: listed } },
      post: `/app/tools/${id}/refresh`,
      form: {},
      sends: [`POST /_localbase/tools/${id}/refresh`, {}],
      says: ["It didn’t answer.", "Tools of Notes"]
    }
  })

  test("what isn’t saved comes back in its form, without the secret", async () => {
    const app = openApp({ api: { [ADD]: [422, refusal("It asks you to sign in <b>.")] } })
    const answer = await app.post("/app/tools", typed)
    expectText(
      answer.body,
      [`role="alert">It asks you to sign in &lt;b&gt;.`, `value="https://notes.test/mcp"`],
      ["tok-1", 'tools-body"']
    )
  })

  test("saving without a new secret says nothing about it, and forgetting it does", async () => {
    const path = `PATCH /_localbase/tools/${id}`
    const sent = async (form: object) => {
      const app = openApp({ api: { [path]: server, [LIST]: listed } })
      await app.post(`/app/tools/${id}/edit`, { ...typed, secret: "", ...form })
      return app.api.changes[0]?.json
    }
    expect(await sent({})).not.toHaveProperty("secret")
    expect(await sent({ forget: "on" })).toMatchObject({ secret: "", header: "" })
    expect(await sent({ secret: "new", forget: "on" })).toMatchObject({ secret: "new" })
  })
})
