// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `access`: browser sign-in providers, email delivery, the
 * authorization policy and managed users.
 */
import { Effect, Result } from "effect"
import { readFileSync } from "node:fs"
import {
  accessSummary,
  type BrowserAccess,
  DEFAULT_BROWSER_PERMISSIONS,
  disableAccess,
  loadAccess,
  type Registration,
  registration,
  saveAccess
} from "../auth/access.ts"
import {
  checkMagicLink,
  EmailNotConfiguredError,
  MagicLinkExistsError,
  planCloudflare,
  planRegistration,
  planRemoveRegistration,
  RegistrationNotFoundError,
  ValidationError
} from "../auth/accessPlans.ts"
import type { Identity } from "../auth/decision.ts"
import { disableEmail, type EmailConfig, emailSummary, loadEmail, saveEmail, validateEmail } from "../auth/email.ts"
import { checkDisableEmail, emailChanged, EmailLoadError, requireEmail, sendTestEmail } from "../auth/emailPlans.ts"
import { adoptBindingIssuer, inviteIssuer, issuersOf, openSignIn } from "../auth/issuers.ts"
import {
  AccessError,
  normalizePolicy,
  type Policy,
  policyJSON,
  revision,
  starterPolicy,
  validEmail
} from "../auth/policy.ts"
import { preparePolicy, ProviderNotConfiguredError, testPolicy } from "../auth/policyPlans.ts"
import { applyPolicy, clearPolicy, loadPolicy } from "../auth/policyStore.ts"
import { validOrigin } from "../auth/urls.ts"
import { sendInvitation, invitationSignIn } from "../auth/userPlans.ts"
import {
  inviteUser,
  listUsers,
  removeUser,
  replaceUserRoles,
  setUserStatus,
  type User,
  userValue
} from "../auth/users.ts"
import { type Ctx, inputf, InputError } from "../cli/cli.ts"
import { withOperation } from "../lease/lease.ts"
import * as J from "../models/json.ts"
import { struct, rawJSON } from "../shared/json.ts"
import { printableASCII } from "../termsafe/termsafe.ts"
import { type Cmd, userAction, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { required } from "./imports.ts"
import { parseScopes } from "./keys.ts"
import { localSessionsCommand, loginLinkCommand } from "./loginlink.ts"
import { noManagerWarning } from "./shared.ts"

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Runs effect holding the root operation lease. */
const withOp = <A, E, R>(e: Env, operation: string, effect: Effect.Effect<A, E, R>) =>
  withOperation(e.root.dir, operation, effect)

const emailOption = (c: Ctx, option: string, field: string) =>
  Effect.flatMap(required(c, option, field), (v) =>
    validEmail(v) === "" ? Effect.fail(inputf(`${field}: Invalid email address`)) : Effect.succeed(v)
  )

/** Domain errors as their messages. */
const accessError = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
  Effect.mapError(eff, (err): E | ReturnType<typeof commandError> =>
    err instanceof AccessError ? commandError(err.message) : err
  )

/** An issuer refusal (an AccessError) as bad input, in its own words; others pass through. */
const issuerInput = <E>(err: E): E | InputError => (err instanceof AccessError ? inputf(err.message) : err)

const userJSON = (u: User) => struct(userValue(u))

/** Puts a group's subcommands in help order. */
const ordered = (c: Cmd, ...names: ReadonlyArray<string>): Cmd => ({
  ...c,
  sub: names.flatMap((n) => (c.sub ?? []).filter((s) => s.name === n))
})

export const accessCommand = (): Cmd =>
  ordered(
    {
      name: "access",
      summary: "Manage browser access",
      sub: [...accessProviderCommands(), ...accessEmailCommands(), ...accessPolicyCommands(), ...accessUserCommands()]
    },
    "show",
    "cloudflare",
    "magic-link",
    "email",
    "oidc",
    "disable",
    "policy",
    "bindings",
    "users",
    "login-link",
    "sessions"
  )

// ---- providers

/** --permissions; undefined when omitted. */
const permissionsOption = (c: Ctx): Effect.Effect<ReadonlyArray<string> | undefined, InputError> => {
  if (!c.has("permissions")) return Effect.succeed(undefined)
  const scopes = parseScopes(c.string("permissions"))
  if (scopes instanceof InputError)
    return Effect.fail(inputf("permissions: " + scopes.message.replace(/^scopes: /, "")))
  return Effect.succeed(scopes)
}

const originOption = (c: Ctx) =>
  Effect.flatMap(required(c, "origin", "origin"), (o) =>
    validOrigin(o)
      ? Effect.succeed(o)
      : Effect.fail(inputf("origin: Expected an exact HTTPS origin without a path, credentials or trailing slash"))
  )

/**
 * The permissions a provider command saves: the ones given, or when none were, the current set, or
 * DEFAULT_BROWSER_PERMISSIONS when browser access is off.
 */
const defaultPermissions = (
  current: BrowserAccess | undefined,
  perms: ReadonlyArray<string> | undefined
): ReadonlyArray<string> => perms ?? current?.permissions ?? DEFAULT_BROWSER_PERMISSIONS

/** The command line's words for a plan's refusal; other errors pass through. */
const planError = <E>(err: E): E | InputError => {
  if (err instanceof ValidationError) return inputf(err.message)
  if (err instanceof EmailNotConfiguredError) {
    return inputf("Configure email delivery before enabling magic-link authentication.")
  }
  if (err instanceof MagicLinkExistsError)
    return inputf(`Remove magic-link registration ${err.id} before adding another.`)
  return err
}

// ---- provider operations

/**
 * Upserts a registration after validating the result. A magic-link one also needs email delivery and
 * no other magic-link registration. It saves even when nothing changed; changed says whether it did.
 */
const saveRegistration = (e: Env, reg: Registration, origin: string, perms: ReadonlyArray<string> | undefined) =>
  withOp(
    e,
    "configure browser access",
    Effect.gen(function* () {
      const current = yield* loadAccess(e.root.dir)
      if (reg.kind === "magic-link") {
        // A file that can't be read is the machine's state (exit 1); none at all is bad input (exit 2).
        const email = yield* Effect.result(requireEmail(e.root.dir))
        if (Result.isFailure(email) && email.failure instanceof EmailLoadError) return yield* email.failure
        const refused = checkMagicLink(current, Result.isSuccess(email) ? email.success : undefined, reg.id)
        if (refused !== undefined) return yield* Effect.fail(planError(refused))
      }
      const planned = planRegistration(current, reg, origin, defaultPermissions(current, perms))
      if (Result.isFailure(planned)) return yield* Effect.fail(planError(planned.failure))
      yield* saveAccess(e.root.dir, planned.success.next)
      return planned.success
    })
  )

/** Saves Cloudflare Access as the provider, even when nothing changed; changed says whether it did. */
const saveCloudflare = (
  e: Env,
  team: string,
  audience: string,
  origin: string,
  perms: ReadonlyArray<string> | undefined
) =>
  withOp(
    e,
    "configure browser access",
    Effect.gen(function* () {
      const current = yield* loadAccess(e.root.dir)
      const planned = planCloudflare(current, team, audience, origin, defaultPermissions(current, perms))
      if (Result.isFailure(planned)) return yield* Effect.fail(planError(planned.failure))
      yield* saveAccess(e.root.dir, planned.success.next)
      return planned.success
    })
  )

/** Removes a registration of one kind. Returns what is left, undefined when access is now disabled. */
const dropRegistration = (e: Env, id: string, kind: string, label: string) =>
  withOp(
    e,
    "configure browser access",
    Effect.gen(function* () {
      const notFound = inputf(`${label} ${id} not found.`)
      const current = yield* loadAccess(e.root.dir)
      const found =
        current !== undefined &&
        current.provider.kind === "direct" &&
        current.provider.registrations.some((r) => r.id === id && r.kind === kind)
      if (!found) return yield* notFound
      const planned = planRemoveRegistration(current, id)
      if (Result.isFailure(planned)) {
        return yield* Effect.fail(planned.failure instanceof RegistrationNotFoundError ? notFound : planned.failure)
      }
      if (planned.success.disable || planned.success.next === undefined) {
        yield* disableAccess(e.root.dir)
        return undefined
      }
      yield* saveAccess(e.root.dir, planned.success.next)
      return planned.success.next
    })
  )

// ---- provider commands

const configured = (cfg: BrowserAccess) => ({ config: accessSummary(cfg), restartRequired: true })

const registrationList = (e: Env, kind: string) =>
  Effect.map(loadAccess(e.root.dir), (current) => {
    if (current === undefined || current.provider.kind !== "direct") return []
    const provider = accessSummary(current)["provider"]
    const regs =
      typeof provider === "object" &&
      provider !== null &&
      "registrations" in provider &&
      Array.isArray(provider.registrations)
        ? (provider.registrations as ReadonlyArray<Record<string, unknown>>) // accessSummary builds this shape
        : []
    return regs.filter((r) => r["kind"] === kind)
  })

const listCommand = (summary: string, kind: string, noun: string): Cmd => ({
  name: "list",
  summary,
  run: withEnv((c, e) =>
    Effect.map(registrationList(e, kind), (regs) => {
      c.info`${regs.length} ${noun} registrations.`
      return { registrations: regs }
    })
  )
})

const removeCommand = (summary: string, kind: string, label: string): Cmd => ({
  name: "remove",
  summary,
  usage: "<provider-id>",
  minArgs: 1,
  maxArgs: 1,
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const id = c.args[0] ?? ""
      const left = yield* dropRegistration(e, id, kind, label)
      yield* e.audit.change("access", "remove-registration", "registration", id)
      if (left === undefined) {
        c.info`Removed ${id} and disabled browser access. Restart LocalBase to apply it.`
        return { removed: true, config: null, restartRequired: true }
      }
      c.info`Removed ${label} ${id}. Restart LocalBase to apply it.`
      return { removed: true, config: accessSummary(left), restartRequired: true }
    })
  )
})

const permissionsFlag = {
  name: "permissions",
  value: "<permission,...>",
  help: "Browser permissions; preserves the current set when omitted"
}
const originFlag = { name: "origin", value: "<https://localbase.example.com>", help: "Exact public UI origin" }

const showCommand = (): Cmd => ({
  name: "show",
  summary: "Show browser identity provider configuration",
  run: withEnv((c, e) =>
    Effect.map(loadAccess(e.root.dir), (cfg) => {
      if (cfg === undefined) {
        c.info`Browser access is not configured.`
        return { config: null }
      }
      c.info`Browser access: ${cfg.provider.kind} for ${printableASCII(cfg.origin)}`
      return { config: accessSummary(cfg) }
    })
  )
})

const cloudflareCommand = (): Cmd => ({
  name: "cloudflare",
  summary: "Configure Cloudflare Access browser authentication",
  options: [
    { name: "team-domain", value: "<team.cloudflareaccess.com>", help: "Cloudflare Access team domain" },
    { name: "audience", value: "<AUD tag>", help: "Cloudflare Access application audience" },
    originFlag,
    permissionsFlag
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const team = yield* required(c, "team-domain", "teamDomain")
      const audience = yield* required(c, "audience", "audience")
      const origin = yield* originOption(c)
      const planned = yield* saveCloudflare(e, team, audience, origin, yield* permissionsOption(c))
      if (planned.changed) yield* e.audit.change("access", "configure-cloudflare", "provider", "browser-access")
      c.info`Saved Cloudflare Access configuration. Restart LocalBase to apply it.`
      return configured(planned.next)
    })
  )
})

const oidcClient = (c: Ctx) =>
  Effect.gen(function* () {
    const secretEnv = c.string("client-secret-env")
    if (c.has("client-secret-env") && !ENV_NAME_RE.test(secretEnv)) {
      return yield* inputf("clientSecretEnv: Invalid string: must match pattern /^[A-Za-z_][A-Za-z0-9_]*$/")
    }
    if (c.bool("public-client") === c.has("client-secret-env")) {
      return yield* inputf("input: Choose exactly one of --public-client or --client-secret-env.")
    }
    if (c.bool("public-client")) return { kind: "none", clientSecret: "" }
    const secret = process.env[secretEnv] ?? ""
    if (secret === "") {
      return yield* inputf(`OpenID Connect client secret environment variable ${secretEnv} is empty or unavailable.`)
    }
    return { kind: "client-secret-basic", clientSecret: secret }
  })

const oidcAddCommand = (): Cmd => ({
  name: "add",
  summary: "Add or update an OpenID Connect registration",
  options: [
    { name: "id", value: "<provider-id>", help: "Stable lowercase registration ID" },
    { name: "name", value: "<Provider name>", help: "Name shown on the sign-in page" },
    { name: "issuer", value: "<https://identity.example.com>", help: "Exact OpenID Connect issuer" },
    { name: "client-id", value: "<CLIENT_ID>", help: "OpenID Connect client ID" },
    {
      name: "client-secret-env",
      value: "<ENVIRONMENT_VARIABLE>",
      help: "Environment variable containing the client secret"
    },
    { name: "public-client", bool: true, help: "Configure an OpenID Connect public client" },
    originFlag,
    permissionsFlag
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const id = yield* required(c, "id", "id")
      const name = yield* required(c, "name", "name")
      const issuer = yield* required(c, "issuer", "issuer")
      const clientId = yield* required(c, "client-id", "clientId")
      const origin = yield* originOption(c)
      const perms = yield* permissionsOption(c)
      const clientAuthentication = yield* oidcClient(c)
      const reg = registration({ kind: "oidc", id, name, issuer, clientId, clientAuthentication })
      const saved = yield* saveRegistration(e, reg, origin, perms)
      if (saved.changed) yield* e.audit.change("access", "upsert-oidc", "registration", id)
      c.info`Saved OpenID Connect registration ${id}. Restart LocalBase to apply it.`
      return configured(saved.next)
    })
  )
})

const magicLinkAddCommand = (): Cmd => ({
  name: "add",
  summary: "Add or update native magic-link authentication",
  options: [
    { name: "id", value: "<email>", help: "Stable lowercase registration ID" },
    { name: "name", value: "<Email>", help: "Name shown on the sign-in page" },
    originFlag,
    permissionsFlag
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const id = yield* required(c, "id", "id")
      const name = yield* required(c, "name", "name")
      const origin = yield* originOption(c)
      const perms = yield* permissionsOption(c)
      const saved = yield* saveRegistration(e, registration({ kind: "magic-link", id, name }), origin, perms)
      if (saved.changed) yield* e.audit.change("access", "upsert-magic-link", "registration", id)
      c.info`Saved magic-link registration ${id}. Restart LocalBase to apply it.`
      return configured(saved.next)
    })
  )
})

const disableCommand = (): Cmd => ({
  name: "disable",
  summary: "Disable browser authentication",
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const disabled = yield* withOp(e, "configure browser access", disableAccess(e.root.dir))
      if (disabled) {
        yield* e.audit.change("access", "disable", "provider", "browser-access")
        c.info`Disabled browser access. Restart LocalBase to apply it.`
      } else {
        c.info`Browser access was already disabled. Restart LocalBase to apply it.`
      }
      return { disabled, restartRequired: disabled }
    })
  )
})

const accessProviderCommands = (): Array<Cmd> => [
  showCommand(),
  cloudflareCommand(),
  {
    name: "oidc",
    summary: "Manage OpenID Connect registrations",
    sub: [
      oidcAddCommand(),
      listCommand("List OpenID Connect registrations", "oidc", "OIDC"),
      removeCommand("Remove an OpenID Connect registration", "oidc", "OpenID Connect registration")
    ]
  },
  {
    name: "magic-link",
    summary: "Manage native magic-link authentication",
    sub: [
      magicLinkAddCommand(),
      listCommand("List magic-link registrations", "magic-link", "magic-link"),
      removeCommand("Remove native magic-link authentication", "magic-link", "Magic-link registration")
    ]
  },
  disableCommand()
]

// ---- email delivery

/** Saves the delivery settings; says whether they differ from before. */
const saveEmailDelivery = (e: Env, cfg: EmailConfig) =>
  withOp(
    e,
    "configure email delivery",
    Effect.gen(function* () {
      // A current file that can't be read counts as changed, and is replaced.
      const previous = yield* Effect.result(loadEmail(e.root.dir))
      const changed = Result.isSuccess(previous) ? emailChanged(previous.success, cfg) : true
      yield* saveEmail(e.root.dir, cfg)
      return changed
    })
  )

const removeEmailDelivery = (e: Env) =>
  withOp(
    e,
    "disable email delivery",
    Effect.gen(function* () {
      if (checkDisableEmail(yield* loadAccess(e.root.dir)) !== undefined) {
        return yield* inputf("Remove the magic-link registration before disabling email delivery.")
      }
      return yield* disableEmail(e.root.dir)
    })
  )

/** The delivery settings the flags describe, the password read from its environment variable. */
const emailConfigOf = (c: Ctx) =>
  Effect.gen(function* () {
    const host = yield* required(c, "host", "host")
    if (!c.has("port")) return yield* inputf("port: Invalid input: expected number, received NaN")
    const port = yield* Effect.result(c.int("port"))
    if (Result.isFailure(port) || port.success === undefined || port.success < 1 || port.success > 65535) {
      return yield* inputf("port: Invalid port")
    }
    const security = yield* required(c, "security", "security")
    if (security !== "tls" && security !== "starttls") {
      return yield* inputf(`security: Invalid option: expected one of "tls"|"starttls"`)
    }
    const from = yield* emailOption(c, "from", "from")
    const passwordEnv = c.string("password-env")
    if (c.has("password-env") && !ENV_NAME_RE.test(passwordEnv)) {
      return yield* inputf("passwordEnv: Invalid string: must match pattern /^[A-Za-z_][A-Za-z0-9_]*$/")
    }
    if ((c.string("username") !== "") !== (passwordEnv !== "")) {
      return yield* inputf("input: Provide both --username and --password-env, or neither.")
    }
    let authentication = { kind: "none", username: "", password: "" }
    if (passwordEnv !== "") {
      const password = process.env[passwordEnv] ?? ""
      if (password === "") {
        return yield* inputf(`SMTP password environment variable ${passwordEnv} is empty or unavailable.`)
      }
      authentication = { kind: "password", username: c.string("username"), password }
    }
    const cfg: EmailConfig = { host, port: port.success, security, authentication, from }
    const invalid = validateEmail(cfg)
    if (invalid !== undefined) return yield* inputf(invalid)
    return cfg
  })

const emailShowCommand = (): Cmd => ({
  name: "show",
  summary: "Show email delivery configuration",
  run: withEnv((c, e) =>
    Effect.map(loadEmail(e.root.dir), (cfg) => {
      if (cfg === undefined) {
        c.info`Email delivery is not configured.`
        return { config: null }
      }
      c.info`Email delivery: ${printableASCII(cfg.host)}:${cfg.port} from ${printableASCII(cfg.from)}`
      return { config: emailSummary(cfg) }
    })
  )
})

const emailConfigureCommand = (): Cmd => ({
  name: "configure",
  summary: "Configure SMTP email delivery",
  options: [
    { name: "host", value: "<smtp.example.com>", help: "SMTP server hostname" },
    { name: "port", value: "<587>", help: "SMTP server port" },
    { name: "security", value: "<tls|starttls>", help: "SMTP transport security" },
    { name: "username", value: "<username>", help: "SMTP username" },
    {
      name: "password-env",
      value: "<ENVIRONMENT_VARIABLE>",
      help: "Environment variable containing the SMTP password"
    },
    { name: "from", value: "<localbase@example.com>", help: "Sender email address" }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const cfg = yield* emailConfigOf(c)
      if (yield* saveEmailDelivery(e, cfg)) {
        yield* e.audit.change("access", "configure-email-delivery", "email-delivery", "smtp")
      }
      c.info`Saved email delivery configuration.`
      return { config: emailSummary(cfg), restartRequired: false }
    })
  )
})

const emailTestCommand = (): Cmd => ({
  name: "test",
  summary: "Send a test email",
  options: [{ name: "to", value: "<person@example.com>", help: "Test recipient" }],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const to = yield* emailOption(c, "to", "to")
      const cfg = yield* loadEmail(e.root.dir)
      if (cfg === undefined) return yield* inputf("Configure email delivery before testing it.")
      yield* sendTestEmail(cfg, to)
      c.info`Sent a test email to ${to}.`
      return { delivered: true, to }
    })
  )
})

const emailDisableCommand = (): Cmd => ({
  name: "disable",
  summary: "Disable email delivery",
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const disabled = yield* removeEmailDelivery(e)
      if (disabled) {
        yield* e.audit.change("access", "disable-email-delivery", "email-delivery", "smtp")
        c.info`Disabled email delivery.`
      } else {
        c.info`Email delivery was already disabled.`
      }
      return { disabled, restartRequired: false }
    })
  )
})

const accessEmailCommands = (): Array<Cmd> => [
  {
    name: "email",
    summary: "Manage email delivery",
    sub: [emailShowCommand(), emailConfigureCommand(), emailTestCommand(), emailDisableCommand()]
  }
]

// ---- policy

const roleCodec = J.struct<{ name: string; description: string; permissions: ReadonlyArray<string> }>(
  "Role",
  "auth.Role",
  { name: J.field(J.string), description: J.field(J.string), permissions: J.field(J.slice(J.string)) }
)
const bindingCodec = J.struct<{
  kind: string
  role: string
  issuer: string
  subject: string
  email: string
  domain: string
}>("Binding", "auth.Binding", {
  kind: J.field(J.string),
  role: J.field(J.string),
  issuer: J.field(J.string, true),
  subject: J.field(J.string, true),
  email: J.field(J.string, true),
  domain: J.field(J.string, true)
})
const policyCodec = J.struct<{
  roles: ReadonlyArray<{ name: string; description: string; permissions: ReadonlyArray<string> }>
  bindings: ReadonlyArray<{
    kind: string
    role: string
    issuer: string
    subject: string
    email: string
    domain: string
  }>
  defaultRole: string | undefined
}>("Policy", "auth.Policy", {
  roles: J.field(J.slice(roleCodec)),
  bindings: J.field(J.slice(bindingCodec)),
  defaultRole: J.field(J.ptr(J.string))
})

/** Decodes a policy file, rejecting unknown fields. */
const strictPolicy = (b: Uint8Array): Policy | string => {
  const r = J.decode(b, policyCodec, { disallowUnknownFields: true })
  if (r.err !== undefined) return r.err.message.replace(/^json: /, "")
  return {
    roles: r.value.roles.map((x) => ({ name: x.name, description: x.description, permissions: [...x.permissions] })),
    bindings: r.value.bindings.map((x) => ({ ...x })),
    defaultRole: r.value.defaultRole
  }
}

const policyValue = (p: Policy) => rawJSON(policyJSON(p))

/** one JSON value, nothing but space after it. */
const validJSON = (b: Uint8Array): boolean => !(J.parse(b) instanceof J.JsonError)

// ---- policy operations

const NO_PROVIDER = "Configure a browser identity provider first."

/** Applies a normalized policy; open says who else can now sign in, "" for nobody. */
const replacePolicy = (e: Env, policy: Policy) =>
  accessError(
    withOp(
      e,
      "configure browser access",
      Effect.gen(function* () {
        const cfg = yield* loadAccess(e.root.dir)
        if (cfg === undefined) return yield* inputf(NO_PROVIDER)
        const existing = yield* loadPolicy(storeOf(e).sql)
        // Both issuer refusals are bad input: a binding that names no provider among several, and a
        // new one that names a provider which isn't configured.
        const refused = preparePolicy(policy, cfg, existing, undefined)
        if (refused !== undefined) return yield* Effect.fail(issuerInput(refused))
        const open = openSignIn(cfg, policy)
        yield* applyPolicy(storeOf(e), policy)
        // The revision is the policy's content, roles and bindings in any order.
        const before = revision(existing)
        return { open, changed: before === undefined || before !== revision(policy) }
      })
    )
  )

/** Applies the first policy: email has every permission and nobody else has any. */
const startPolicy = (e: Env, email: string, asked: string) =>
  accessError(
    withOp(
      e,
      "configure browser access",
      Effect.gen(function* () {
        const cfg = yield* loadAccess(e.root.dir)
        if (cfg === undefined) return yield* inputf(NO_PROVIDER)
        if ((yield* loadPolicy(storeOf(e).sql)) !== undefined) {
          return yield* inputf(
            "A browser access policy already exists. Change it with local-base access policy apply, or invite someone with local-base access users invite."
          )
        }
        const issuer = inviteIssuer(asked, email, issuersOf(cfg), undefined)
        if (issuer instanceof AccessError) return yield* Effect.fail(issuerInput(issuer))
        const policy = starterPolicy(email, issuer)
        yield* applyPolicy(storeOf(e), policy)
        return policy
      })
    )
  )

const adoptIssuer = (e: Env, issuer: string) =>
  accessError(
    withOp(
      e,
      "configure browser access",
      Effect.gen(function* () {
        const cfg = yield* loadAccess(e.root.dir)
        return yield* Effect.mapError(adoptBindingIssuer(storeOf(e), cfg, issuer), issuerInput)
      })
    )
  )

/** The normalized policy in a file. */
const readPolicyFile = (file: string) =>
  Effect.gen(function* () {
    if (file === "") return yield* inputf("file: Too small: expected string to have >=1 characters")
    let bytes: Uint8Array
    try {
      bytes = readFileSync(file)
    } catch {
      return yield* inputf(`Unable to read access policy: ${file}`)
    }
    if (!validJSON(bytes)) return yield* inputf("Access policy must be valid JSON.")
    const policy = strictPolicy(bytes)
    if (typeof policy === "string") return yield* inputf(`Invalid access policy: ${policy}`)
    // Normalizes in place, so issuer binding and refusals see the policy as it will be stored.
    const invalid = normalizePolicy(policy)
    if (invalid !== undefined) return yield* inputf(`Invalid access policy: ${invalid.message}`)
    return policy
  })

// ---- policy commands

const policyShowCommand = (): Cmd => ({
  name: "show",
  summary: "Show the browser authorization policy",
  run: withEnv((c, e) =>
    Effect.map(loadPolicy(storeOf(e).sql), (policy) => {
      if (policy === undefined) {
        c.info`Browser access policy is not configured.`
        return { policy: null }
      }
      c.info`Browser access policy: ${policy.roles.length} roles, ${policy.bindings.length} bindings.`
      return { policy: policyValue(policy) }
    })
  )
})

const policyApplyCommand = (): Cmd => ({
  name: "apply",
  summary: "Atomically apply a browser authorization policy",
  options: [{ name: "file", value: "<policy.json>", help: "Complete policy JSON file" }],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const policy = yield* readPolicyFile(yield* required(c, "file", "file"))
      const warn = yield* noManagerWarning(c, e)
      const { open, changed } = yield* replacePolicy(e, policy)
      if (changed) yield* e.audit.policyApplied(policy)
      c.info`Saved browser access policy. Changes apply immediately.`
      if (open !== "") c.info`${open}`
      yield* warn
      return { policy: policyValue(policy), restartRequired: false }
    })
  )
})

const policyStarterCommand = (): Cmd => ({
  name: "starter",
  summary: "Give one address every permission, and nobody else anything",
  options: [
    { name: "email", value: "<person@example.com>", help: "The verified address that gets every permission" },
    {
      name: "issuer",
      value: "<https://identity.example.com>",
      help: "The sign-in provider that address uses; needed when several are configured"
    }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const email = yield* emailOption(c, "email", "email")
      const policy = yield* startPolicy(e, email, c.string("issuer"))
      yield* e.audit.policyApplied(policy)
      c.info`Saved browser access policy: ${email} has every permission, and nobody else has anything. Changes apply immediately.`
      return { policy: policyValue(policy), restartRequired: false }
    })
  )
})

const policyTestCommand = (): Cmd => ({
  name: "test",
  summary: "Evaluate a browser identity against the local policy",
  options: [
    { name: "issuer", value: "<https://identity.example.com>", help: "Verified identity issuer" },
    { name: "subject", value: "<subject>", help: "Exact verified subject" },
    { name: "email", value: "<person@example.com>", help: "Verified email address" }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const issuer = yield* required(c, "issuer", "issuer")
      const subject = yield* required(c, "subject", "subject")
      if (subject === "" || Buffer.byteLength(subject) > 512) return yield* inputf("subject: Invalid subject")
      const verifiedEmail = c.has("email") ? yield* emailOption(c, "email", "email") : ""
      const id: Identity = { issuer, subject, verifiedEmail }
      const cfg = yield* loadAccess(e.root.dir)
      const r = yield* testPolicy(storeOf(e), cfg, id).pipe(
        Effect.mapError((err) => (err instanceof ProviderNotConfiguredError ? inputf(NO_PROVIDER) : err))
      )
      const d = r.decision
      c.info`Matched ${d.matchedRoles.length} roles and ${d.permissions.length} permissions.`
      return { policyConfigured: r.policyConfigured, matchedRoles: d.matchedRoles, permissions: d.permissions }
    })
  )
})

const policyClearCommand = (): Cmd => ({
  name: "clear",
  summary: "Clear the local policy and use provider-wide permissions",
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const warn = yield* noManagerWarning(c, e)
      // Needs no provider: it only ever falls back to the provider-wide permissions.
      const cleared = yield* accessError(withOp(e, "configure browser access", clearPolicy(storeOf(e))))
      if (cleared) {
        yield* e.audit.change("access", "clear-policy", "policy", "")
        c.info`Cleared browser access policy. Provider-wide permissions now apply.`
        yield* warn
      } else {
        c.info`Browser access policy was already clear.`
      }
      return { cleared, restartRequired: false }
    })
  )
})

const bindingsAdoptCommand = (): Cmd => ({
  name: "adopt",
  summary: "Give every email binding and invitation that names no provider this one",
  options: [
    { name: "issuer", value: "<https://identity.example.com>", help: "A configured sign-in provider's issuer" }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const issuer = yield* required(c, "issuer", "issuer")
      const adopted = yield* adoptIssuer(e, issuer)
      if (adopted > 0) yield* e.audit.change("access", "adopt-binding-issuer", "issuer", issuer, ["count", adopted])
      c.info`${adopted} email bindings and invitations now trust ${printableASCII(issuer)}.`
      return { adopted, issuer }
    })
  )
})

const accessPolicyCommands = (): Array<Cmd> => [
  {
    name: "policy",
    summary: "Manage browser authorization policy",
    sub: [policyShowCommand(), policyApplyCommand(), policyStarterCommand(), policyTestCommand(), policyClearCommand()]
  },
  {
    name: "bindings",
    summary: "Name the sign-in provider on older email bindings and invitations",
    sub: [bindingsAdoptCommand()]
  }
]

// ---- users

const rolesOption = (c: Ctx, min: number) =>
  Effect.flatMap(required(c, "roles", "roles"), (v) => {
    const roles = v.trim() === "" ? [] : v.split(",").map((r) => r.trim())
    return roles.length < min
      ? Effect.fail(inputf(`roles: Too small: expected array to have >=${min} items`))
      : Effect.succeed(roles)
  })

/** Records a person who may sign in. email delivery is resolved before anything is written. */
const inviteBrowserUser = (e: Env, email: string, roles: ReadonlyArray<string>, asked: string, send: boolean) =>
  accessError(
    withOp(
      e,
      "provision a browser user",
      Effect.gen(function* () {
        const cfg = yield* loadAccess(e.root.dir)
        if (cfg === undefined) return yield* inputf(NO_PROVIDER)
        let delivery: EmailConfig | undefined
        if (send) {
          delivery = yield* requireEmail(e.root.dir).pipe(
            Effect.mapError((err) =>
              err instanceof EmailNotConfiguredError
                ? inputf("Configure email delivery before sending an invitation email.")
                : err
            )
          )
        }
        const issuer = inviteIssuer(asked, email, issuersOf(cfg), undefined)
        if (issuer instanceof AccessError) return yield* Effect.fail(issuerInput(issuer))
        const user = yield* inviteUser(storeOf(e), email, roles, issuer)
        return { user, signIn: invitationSignIn(cfg), delivery }
      })
    )
  )

const inviteCommand = (): Cmd => ({
  name: "invite",
  summary: "Provision a browser user by verified email",
  options: [
    { name: "email", value: "<person@example.com>", help: "Verified email address" },
    { name: "roles", value: "<role,...>", help: "Named roles to grant after first sign-in" },
    { name: "send-email", bool: true, help: "Send the invitation using configured email delivery" },
    {
      name: "issuer",
      value: "<https://identity.example.com>",
      help: "The sign-in provider this person will use; needed when several are configured"
    }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const email = yield* emailOption(c, "email", "email")
      const roles = yield* rolesOption(c, 1)
      const { user, signIn, delivery } = yield* inviteBrowserUser(
        e,
        email,
        roles,
        c.string("issuer"),
        c.bool("send-email")
      )
      yield* e.audit.change("access", "invite-user", "user", user.id)
      const delivered =
        delivery !== undefined && Result.isSuccess(yield* Effect.result(sendInvitation(delivery, user.email, signIn)))
      if (delivered) c.info`Invited ${user.email} and sent an email.`
      else if (delivery !== undefined) {
        // Without the mail server's words.
        c.error`Invited ${printableASCII(user.email)}, but the email could not be sent. Sign in at ${printableASCII(signIn)}`
      } else {
        c.info`Invited ${printableASCII(user.email)}. Sign in at ${printableASCII(signIn)}`
      }
      return { user: userJSON(user), signInUrl: signIn, emailDelivered: delivered }
    })
  )
})

const rolesCommand = (): Cmd => ({
  name: "roles",
  summary: "Replace a browser user's named roles",
  options: [
    { name: "email", value: "<person@example.com>", help: "Managed user email address" },
    { name: "roles", value: "<role,...>", help: "Complete named role set, or empty to grant none" }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const email = yield* emailOption(c, "email", "email")
      const roles = yield* rolesOption(c, 0)
      const warn = yield* noManagerWarning(c, e)
      const { user, changed } = yield* accessError(
        withOp(e, "replace browser user roles", replaceUserRoles(storeOf(e), email, roles))
      )
      if (changed) yield* e.audit.change("access", "replace-user-roles", "user", user.id)
      c.info`Replaced roles for ${user.email}.`
      yield* warn
      return { user: userJSON(user) }
    })
  )
})

/** enable, disable and remove: one change to one person, by email. An empty status removes. */
const userCommand = (name: string, summary: string, operation: string, verb: string, status: string): Cmd => ({
  name,
  summary,
  options: [{ name: "email", value: "<person@example.com>", help: "Managed user email address" }],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const email = yield* emailOption(c, "email", "email")
      const warn = yield* noManagerWarning(c, e)
      // Removing always changes something: a removed person isn't found.
      const { user, changed } = yield* accessError(
        withOp(
          e,
          operation,
          status === ""
            ? Effect.map(removeUser(storeOf(e), email), (user) => ({ user, changed: true }))
            : setUserStatus(storeOf(e), email, status)
        )
      )
      if (changed) yield* e.audit.change("access", userAction(status), "user", user.id)
      c.info`${verb} ${user.email}.`
      yield* warn
      return { user: userJSON(user) }
    })
  )
})

const usersListCommand = (): Cmd => ({
  name: "list",
  summary: "List provisioned browser users",
  run: withEnv((c, e) =>
    Effect.map(listUsers(storeOf(e)), (users) => {
      c.info`${users.length} managed users.`
      return { users: users.map(userJSON) }
    })
  )
})

const accessUserCommands = (): Array<Cmd> => [
  {
    name: "users",
    summary: "Provision and manage browser users",
    sub: [
      usersListCommand(),
      inviteCommand(),
      rolesCommand(),
      userCommand("enable", "Enable a browser user", "enable a browser user", "Enabled", "active"),
      userCommand(
        "disable",
        "Disable a browser user and revoke all browser permissions",
        "disable a browser user",
        "Disabled",
        "disabled"
      ),
      userCommand("remove", "Remove a browser user and linked identities", "remove a browser user", "Removed", "")
    ]
  },
  loginLinkCommand(),
  localSessionsCommand()
]
