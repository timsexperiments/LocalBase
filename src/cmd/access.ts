// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `access`: browser sign-in providers, email delivery, the
 * authorization policy and managed users.
 */
import { Effect } from "effect"
import {
  accessSummary,
  type BrowserAccess,
  disableAccess,
  loadAccess,
  type Registration,
  registration,
  registrationSummary
} from "../auth/access.ts"
import {
  EmailNotConfiguredError,
  MagicLinkExistsError,
  RegistrationNotFoundError,
  ValidationError
} from "../auth/accessPlans.ts"
import {
  changePerson,
  configureCloudflare,
  configureEmailDelivery,
  configureRegistration,
  disableEmailDelivery,
  grantToRole,
  hostApproves,
  invitePerson,
  PolicyExistsError,
  removeSignInRegistration,
  startPolicy,
  storePolicy,
  type UserAction
} from "../auth/accessWrites.ts"
import { type EmailConfig, emailSummary, loadEmail, validateEmail } from "../auth/email.ts"
import { EmailInUseError, requireEmail, sendTestEmail } from "../auth/emailPlans.ts"
import { adoptBindingIssuer, openSignIn } from "../auth/issuers.ts"
import { keysLeftBy } from "../auth/apiKeys.ts"
import { publicKey } from "../auth/keys.ts"
import { AccessError, normalizePolicy, type Policy, policyJSON, readPolicy } from "../auth/policy.ts"
import { preparePolicy, ProviderNotConfiguredError, testPolicy } from "../auth/policyPlans.ts"
import { clearPolicy, loadPolicy } from "../auth/policyStore.ts"
import { agedRoles, grantCommand } from "../auth/roleAge.ts"
import { validOrigin } from "../auth/urls.ts"
import { sendInvitation } from "../auth/userPlans.ts"
import { listUsers, signOutPerson, type User, userValue } from "../auth/users.ts"
import { type Ctx, inputf } from "../cli/cli.ts"
import { withOperation } from "../lease/lease.ts"
import { struct, rawJSON } from "../shared/json.ts"
import { printableASCII } from "../termsafe/termsafe.ts"
import { type Cmd, withEnv } from "./common.ts"
import { type Env, storeOf } from "./env.ts"
import { commandError } from "./errors.ts"
import { localSessionsCommand, loginLinkCommand } from "./loginlink.ts"
import { emailOption, permissionsOption, readInputFile, required, secretFromEnv } from "./options.ts"
import { noManagerWarning } from "./shared.ts"

const ISSUER_REFUSALS: ReadonlyArray<string> = ["issuer-required", "issuer-unknown"]

/** A refused change in the command line's words; purpose is what email delivery was needed for. */
const accessWords =
  (purpose = "") =>
  <E>(err: E) => {
    if (err instanceof ValidationError) return inputf(err.message)
    if (err instanceof ProviderNotConfiguredError) return inputf("Configure a browser identity provider first.")
    if (err instanceof EmailNotConfiguredError) return inputf(`Configure email delivery before ${purpose}.`)
    if (err instanceof EmailInUseError) {
      return inputf("Remove the magic-link registration before disabling email delivery.")
    }
    if (err instanceof MagicLinkExistsError) {
      return inputf(`Remove magic-link registration ${err.id} before adding another.`)
    }
    if (err instanceof PolicyExistsError) {
      return inputf(
        "A browser access policy already exists. Change it with local-base access policy apply, or invite someone with local-base access users invite."
      )
    }
    if (err instanceof AccessError) {
      return ISSUER_REFUSALS.includes(err.code) ? inputf(err.message) : commandError(err.message)
    }
    return err
  }

/** Makes a change to the access settings as they are once the root is leased. */
const changing = <A, E, R>(
  e: Env,
  operation: string,
  change: (current: BrowserAccess | undefined) => Effect.Effect<A, E, R>,
  purpose = ""
) =>
  withOperation(e.root.dir, operation, Effect.flatMap(loadAccess(e.root.dir), change)).pipe(
    Effect.mapError(accessWords(purpose))
  )

const CONFIGURE = "configure browser access"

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

const originOption = (c: Ctx) =>
  Effect.flatMap(required(c, "origin", "origin"), (o) =>
    validOrigin(o)
      ? Effect.succeed(o)
      : Effect.fail(inputf("origin: Expected an exact HTTPS origin without a path, credentials or trailing slash"))
  )

/** Adds or updates a registration, records it when it changed, and returns the command's result. */
const saveRegistration = (c: Ctx, e: Env, reg: Registration, origin: string) =>
  Effect.gen(function* () {
    const permissions = yield* permissionsOption(c, "permissions")
    const saved = yield* changing(
      e,
      CONFIGURE,
      (current) => configureRegistration(e.root.dir, current, reg, origin, permissions, hostApproves),
      "enabling magic-link authentication"
    )
    if (saved.changed) yield* e.audit.change("access", `upsert-${reg.kind}`, "registration", reg.id)
    return configured(saved.next)
  })

const configured = (cfg: BrowserAccess) => ({ config: accessSummary(cfg), restartRequired: true })

const listCommand = (summary: string, kind: string, noun: string): Cmd => ({
  name: "list",
  summary,
  run: withEnv((c, e) =>
    Effect.map(loadAccess(e.root.dir), (current) => {
      const registrations = (current?.provider.registrations ?? [])
        .filter((r) => r.kind === kind)
        .map(registrationSummary)
      c.info`${registrations.length} ${noun} registrations.`
      return { registrations }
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
      const left = yield* changing(e, CONFIGURE, (current) =>
        removeSignInRegistration(e.root.dir, current, id, hostApproves, kind)
      ).pipe(
        Effect.mapError((err) => (err instanceof RegistrationNotFoundError ? inputf(`${label} ${id} not found.`) : err))
      )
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
      const teamDomain = yield* required(c, "team-domain", "teamDomain")
      const audience = yield* required(c, "audience", "audience")
      const origin = yield* originOption(c)
      const permissions = yield* permissionsOption(c, "permissions")
      const planned = yield* changing(e, CONFIGURE, (current) =>
        configureCloudflare(e.root.dir, current, { teamDomain, audience, origin, permissions }, hostApproves)
      )
      if (planned.changed) yield* e.audit.change("access", "configure-cloudflare", "provider", "browser-access")
      c.info`Saved Cloudflare Access configuration. Restart LocalBase to apply it.`
      return configured(planned.next)
    })
  )
})

const oidcClient = (c: Ctx) =>
  Effect.gen(function* () {
    if (c.bool("public-client") === c.has("client-secret-env")) {
      return yield* inputf("input: Choose exactly one of --public-client or --client-secret-env.")
    }
    const clientSecret = yield* secretFromEnv(c, "client-secret-env", "clientSecretEnv", "OpenID Connect client secret")
    return { kind: clientSecret === "" ? "none" : "client-secret-basic", clientSecret }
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
      const clientAuthentication = yield* oidcClient(c)
      const reg = registration({ kind: "oidc", id, name, issuer, clientId, clientAuthentication })
      const saved = yield* saveRegistration(c, e, reg, origin)
      c.info`Saved OpenID Connect registration ${id}. Restart LocalBase to apply it.`
      return saved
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
      const saved = yield* saveRegistration(c, e, registration({ kind: "magic-link", id, name }), origin)
      c.info`Saved magic-link registration ${id}. Restart LocalBase to apply it.`
      return saved
    })
  )
})

const disableCommand = (): Cmd => ({
  name: "disable",
  summary: "Disable browser authentication",
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const disabled = yield* withOperation(e.root.dir, CONFIGURE, disableAccess(e.root.dir))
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

/** The delivery settings the flags describe, the password read from its environment variable. */
const emailConfigOf = (c: Ctx) =>
  Effect.gen(function* () {
    const host = yield* required(c, "host", "host")
    if (!c.has("port")) return yield* inputf("port: Invalid input: expected number, received NaN")
    const port = yield* Effect.orElseSucceed(c.int("port"), () => 0)
    if (port === undefined || port < 1 || port > 65535) return yield* inputf("port: Invalid port")
    const security = yield* required(c, "security", "security")
    if (security !== "tls" && security !== "starttls") {
      return yield* inputf(`security: Invalid option: expected one of "tls"|"starttls"`)
    }
    const from = yield* emailOption(c, "from")
    const username = c.string("username")
    if ((username !== "") !== c.has("password-env")) {
      return yield* inputf("input: Provide both --username and --password-env, or neither.")
    }
    const password = yield* secretFromEnv(c, "password-env", "passwordEnv", "SMTP password")
    const authentication = { kind: password === "" ? "none" : "password", username, password }
    const cfg: EmailConfig = { host, port, security, authentication, from }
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
      if (yield* withOperation(e.root.dir, "configure email delivery", configureEmailDelivery(e.root.dir, cfg))) {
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
      const to = yield* emailOption(c, "to")
      const delivery = yield* requireEmail(e.root.dir).pipe(Effect.mapError(accessWords("testing it")))
      yield* sendTestEmail(delivery, to)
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
      const disabled = yield* changing(e, "disable email delivery", (current) =>
        disableEmailDelivery(e.root.dir, current)
      )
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

const policyValue = (p: Policy) => rawJSON(policyJSON(p))

/** The normalized policy in a file. */
const readPolicyFile = (file: string) =>
  Effect.gen(function* () {
    if (file === "") return yield* inputf("file: Too small: expected string to have >=1 characters")
    const text = Buffer.from(yield* readInputFile(file, `Unable to read access policy: ${file}`)).toString("utf8")
    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => inputf("Access policy must be valid JSON.")
    })
    const policy = yield* Effect.mapError(Effect.fromResult(readPolicy(json)), (e) =>
      inputf(`Invalid access policy: ${e.message}`)
    )
    // Normalizes in place, so issuer binding and refusals see the policy as it will be stored.
    const invalid = normalizePolicy(policy)
    if (invalid !== undefined) return yield* inputf(`Invalid access policy: ${invalid.message}`)
    return policy
  })

const policyShowCommand = (): Cmd => ({
  name: "show",
  summary: "Show the browser authorization policy",
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const policy = yield* loadPolicy(storeOf(e).sql)
      if (policy === undefined) {
        c.info`Browser access policy is not configured.`
        return { policy: null }
      }
      c.info`Browser access policy: ${policy.roles.length} roles, ${policy.bindings.length} bindings.`
      const behind = (yield* agedRoles(storeOf(e).sql)).filter((r) => r.newer.length > 0)
      for (const { name, newer } of behind) {
        c.info`The role ${name} lacks newer permissions: ${newer.join(", ")}. Unless that is on purpose, add them with: ${grantCommand(name)}`
      }
      return {
        policy: policyValue(policy),
        ...(behind.length > 0 ? { newerPermissions: Object.fromEntries(behind.map((r) => [r.name, r.newer])) } : {})
      }
    })
  )
})

const policyGrantCommand = (): Cmd => ({
  name: "grant",
  summary: "Add permissions to a role: the ones newer than it, or those you name",
  usage: "<role>",
  minArgs: 1,
  maxArgs: 1,
  options: [
    {
      name: "permissions",
      value: "<permission,...>",
      help: "What to add; without it, every permission newer than the role"
    }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const role = c.args[0] ?? ""
      const asked = yield* permissionsOption(c, "permissions")
      const { id, added } = yield* withOperation(e.root.dir, CONFIGURE, grantToRole(storeOf(e), role, asked)).pipe(
        Effect.mapError(accessWords())
      )
      if (added.length > 0) {
        yield* e.audit.change("access", "grant-permissions", "role", id, ["scopes", added.join(",")])
        c.info`Added to the role ${role}: ${added.join(", ")}. Changes apply immediately.`
      } else if (asked === undefined) {
        c.info`Nothing added: no permission is newer than the role ${role}. To add one it was made without, name it with --permissions.`
      } else c.info`Nothing added: the role ${role} already has these permissions.`
      return { role, added }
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
      const { open, changed } = yield* changing(e, CONFIGURE, (current) =>
        Effect.gen(function* () {
          const existing = yield* loadPolicy(storeOf(e).sql)
          const refused = preparePolicy(policy, current, existing, undefined)
          if (refused !== undefined) return yield* refused
          return { open: openSignIn(current, policy), changed: yield* storePolicy(storeOf(e), existing, policy) }
        })
      )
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
      const email = yield* emailOption(c, "email")
      const policy = yield* changing(e, CONFIGURE, (current) =>
        startPolicy(storeOf(e), current, email, c.string("issuer"))
      )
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
      const verifiedEmail = c.has("email") ? yield* emailOption(c, "email") : ""
      const cfg = yield* loadAccess(e.root.dir)
      const r = yield* testPolicy(storeOf(e), cfg, { issuer, subject, verifiedEmail }).pipe(
        Effect.mapError(accessWords())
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
      const cleared = yield* withOperation(e.root.dir, CONFIGURE, clearPolicy(storeOf(e))).pipe(
        Effect.mapError(accessWords())
      )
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
      const adopted = yield* changing(e, CONFIGURE, (current) => adoptBindingIssuer(storeOf(e), current, issuer))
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
    sub: [
      policyShowCommand(),
      policyApplyCommand(),
      policyStarterCommand(),
      policyGrantCommand(),
      policyTestCommand(),
      policyClearCommand()
    ]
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
      const email = yield* emailOption(c, "email")
      const roles = yield* rolesOption(c, 1)
      const asked = { email, roles, issuer: c.string("issuer"), sendEmail: c.bool("send-email") }
      const invited = yield* changing(
        e,
        "provision a browser user",
        (current) => invitePerson(storeOf(e), e.root.dir, current, asked, undefined),
        "sending an invitation email"
      )
      const { user, signInUrl } = invited
      yield* e.audit.change("access", "invite-user", "user", user.id)
      const emailDelivered = yield* sendInvitation(invited)
      if (emailDelivered) c.info`Invited ${user.email} and sent an email.`
      else if (asked.sendEmail) {
        c.error`Invited ${printableASCII(user.email)}, but the email could not be sent. Sign in at ${printableASCII(signInUrl)}`
      } else {
        c.info`Invited ${printableASCII(user.email)}. Sign in at ${printableASCII(signInUrl)}`
      }
      return { user: userJSON(user), signInUrl, emailDelivered }
    })
  )
})

/** Makes one change to one person, records it and says verb. */
const changeUser = (
  c: Ctx,
  e: Env,
  action: UserAction,
  operation: string,
  verb: string,
  email: string,
  roles?: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const warn = yield* noManagerWarning(c, e)
    const { user, changed } = yield* withOperation(
      e.root.dir,
      operation,
      changePerson(storeOf(e), action, email, roles)
    ).pipe(Effect.mapError(accessWords()))
    if (changed) yield* e.audit.change("access", action, "user", user.id)
    c.info`${verb} ${user.email}.`
    const left = action === "remove-user" ? { keysLeft: yield* tellKeysLeft(c, e, user) } : {}
    yield* warn
    return { user: userJSON(user), ...left }
  })

/** Says which API keys a removed person leaves working, and how to end them. */
const tellKeysLeft = (c: Ctx, e: Env, user: User) =>
  Effect.gen(function* () {
    const { keys, unknown } = yield* keysLeftBy(storeOf(e).sql, user)
    c.info`They are signed out. API keys keep working until you revoke them.`
    if (keys.length > 0) {
      c.info`Working keys they made or rotated, or that were made with one of those:`
      for (const k of keys) c.info`  ${k.name}: local-base keys revoke ${k.id}`
    }
    if (unknown > 0) {
      c.info`Working keys with no record of who made them: ${unknown}. See them with: local-base keys list`
    }
    return { count: keys.length, keys: keys.map((k) => publicKey(k)), unknownMaker: unknown }
  })

const signOutCommand = (): Cmd => ({
  name: "sign-out",
  summary: "End every session of one person, with a provider or an email link",
  options: [{ name: "email", value: "<person@example.com>", help: "The address they sign in with" }],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const email = yield* emailOption(c, "email")
      const { ended, user } = yield* signOutPerson(storeOf(e), email)
      if (ended > 0) yield* e.audit.change("access", "sign-out-user", "user", user?.id ?? "")
      c.info`Ended ${ended} sessions of ${email}.`
      return { sessionsEnded: ended }
    })
  )
})

const userEmailFlag = { name: "email", value: "<person@example.com>", help: "Managed user email address" }

const rolesCommand = (): Cmd => ({
  name: "roles",
  summary: "Replace a browser user's named roles",
  options: [
    userEmailFlag,
    { name: "roles", value: "<role,...>", help: "Complete named role set, or empty to grant none" }
  ],
  run: withEnv((c, e) =>
    Effect.gen(function* () {
      const email = yield* emailOption(c, "email")
      const roles = yield* rolesOption(c, 0)
      return yield* changeUser(
        c,
        e,
        "replace-user-roles",
        "replace browser user roles",
        "Replaced roles for",
        email,
        roles
      )
    })
  )
})

const userCommand = (name: string, summary: string, verb: string, action: UserAction): Cmd => ({
  name,
  summary,
  options: [userEmailFlag],
  run: withEnv((c, e) =>
    Effect.flatMap(emailOption(c, "email"), (email) => changeUser(c, e, action, `${name} a browser user`, verb, email))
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
      userCommand("enable", "Enable a browser user", "Enabled", "enable-user"),
      userCommand("disable", "Disable a browser user and revoke all browser permissions", "Disabled", "disable-user"),
      userCommand("remove", "Remove a browser user and sign them out", "Removed", "remove-user"),
      signOutCommand()
    ]
  },
  loginLinkCommand(),
  localSessionsCommand()
]
