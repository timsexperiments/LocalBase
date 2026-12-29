# Authentication and authorization

> For a browser on the same computer, you don't need any of this: see the [first-run sign-in link](first-run-sign-in.md). `--no-auth` is [for local development only](no-auth.md).

LocalBase separates browser users from machine clients.

| Caller              | Credential                                             | Configuration           |
| ------------------- | ------------------------------------------------------ | ----------------------- |
| Browser user        | Cloudflare Access, OIDC, or magic-link session         | `local-base access ...` |
| Machine client      | Scoped LocalBase API key                               | `local-base keys ...`   |
| Local administrator | Read and write access to the LocalBase data directory  | Local CLI               |

The browser UI does not accept API keys. LocalBase does not provide an
unauthenticated LAN mode or a shared-link bypass. Keep the gateway bound to
loopback and publish it through an authenticated HTTPS proxy when remote access
is required.

## Choose a browser provider

Cloudflare Access is the shortest setup when a Cloudflare Tunnel already
publishes LocalBase. LocalBase verifies the Access application token at the
origin, including its signature, issuer, audience, and expiry.

```bash
local-base --non-interactive --json access cloudflare \
  --team-domain "$LOCALBASE_ACCESS_TEAM_DOMAIN" \
  --audience "$LOCALBASE_ACCESS_AUDIENCE" \
  --origin "$LOCALBASE_PUBLIC_ORIGIN" \
  --permissions 'inference:chat,models:read'
local-base --non-interactive --json restart
```

Use direct OpenID Connect when the operator does not want Cloudflare Access.
LocalBase uses Authorization Code with PKCE and stores an opaque, HTTP-only
session cookie. Register `${LOCALBASE_PUBLIC_ORIGIN}/oidc/callback` as the exact
redirect URI at the provider.

```bash
local-base --non-interactive --json access oidc add \
  --id company \
  --name "Company sign-in" \
  --issuer "$LOCALBASE_OIDC_ISSUER" \
  --client-id "$LOCALBASE_OIDC_CLIENT_ID" \
  --client-secret-env LOCALBASE_OIDC_CLIENT_SECRET \
  --origin "$LOCALBASE_PUBLIC_ORIGIN" \
  --permissions 'inference:chat,models:read'
local-base --non-interactive --json restart
```

The variable named by `--client-secret-env` must exist in the command
environment. LocalBase stores the secret privately and never returns it from
the CLI, management endpoint, or browser UI. Use `--public-client` only for a
provider registration that explicitly permits public clients.

`--permissions` applies to everyone the provider accepts, and for a public issuer
such as Google that may be anyone with an account. Without it, signing in
gives nothing until a policy or an invitation says otherwise.

Never give everyone a provider accepts `models:manage`, `access:manage`,
`keys:manage` or `system:manage`. These are powerful permissions: `models:manage`
decides what this computer downloads and runs, `access:manage` and `keys:manage`
decide who gets in and what they may do, and `system:manage` changes how the
service itself behaves. Give them to named people, with a role and a binding, as
in the policy below.

To give yourself access, name your address. It gets every permission, and nobody
else gets anything:

```bash
local-base --non-interactive --json access policy starter --email you@example.com
```

Each registration has a stable ID and display name. Repeat the command with a
different ID to add another provider; using an existing ID updates it. With
multiple registrations, `/app/login` presents a provider picker. Automation can
list and remove registrations with `access oidc list` and
`access oidc remove ID`.
Removing the last registration disables browser access.

OIDC discovery keeps this integration provider-neutral. Google, Microsoft
Entra, Okta, Auth0, Keycloak, and other standards-compliant OIDC providers use
the same command and callback.

LocalBase does not consume SAML assertions directly. Put a SAML provider behind
Cloudflare Access or an identity broker that exposes OpenID Connect to
LocalBase. This keeps one verified identity contract inside the gateway.

### Email delivery

Configure SMTP delivery once. Pass the password through an environment
variable; LocalBase never returns it from later reads.

```bash
export LOCALBASE_SMTP_PASSWORD='...'
local-base --non-interactive access email configure \
  --host smtp.example.com \
  --port 587 \
  --security starttls \
  --username localbase \
  --password-env LOCALBASE_SMTP_PASSWORD \
  --from localbase@example.com
local-base --non-interactive access email test --to owner@example.com
local-base access email show --json
```

Use `--security tls` for implicit TLS, commonly on port 465. Omit `--username`
and `--password-env` only when the SMTP server does not require authentication.
LocalBase stores `email-delivery.json` with owner-only permissions.
`local-base access email disable` removes it.

### Native magic links

Magic-link authentication is limited to managed users created with
`local-base access users invite`. Configure SMTP first, then add the native
registration:

```bash
local-base --non-interactive --json access magic-link add \
  --id email \
  --name "Email sign-in" \
  --origin "$LOCALBASE_PUBLIC_ORIGIN"
local-base --non-interactive --json restart
```

The sign-in page accepts an invited email address without revealing whether it
exists. While a link is unused and unexpired, a new request for that user sends
nothing; once it has been used or has expired, the next request sends a new
one. A link that couldn't be delivered is dropped, so asking again sends a new
one at once. Links expire after 15 minutes and are consumed only by an explicit
sign-in confirmation. Raw link tokens are not stored. Use
`access magic-link list` and `access magic-link remove ID` for automation.
Email delivery cannot be disabled while the registration exists.

## Limit browser permissions

Provider permissions apply to every verified browser user unless a local access
policy is configured. A policy maps verified identities to named roles. Email
bindings only match provider-verified email claims.

A default role gives its permissions to everyone who signs in, whoever they are.
It is a deliberate choice, and `local-base doctor`, `local-base status` and the
access page say what it means. Someone with no permissions gets no session, and
a page telling them so.

Email and domain bindings trust one sign-in provider, so a provider you add
later can't claim someone's address and take their role. With one provider
configured, you can leave `issuer` out and LocalBase uses it. With several, each
binding must name its provider's issuer. For OIDC that is the issuer you
registered, for Cloudflare Access `https://<team-domain>`, and for magic links
`<origin>/magic-link`.

```json
{
  "roles": [
    {
      "name": "admin",
      "permissions": [
        "access:read",
        "access:manage",
        "keys:read",
        "keys:manage",
        "models:read",
        "models:manage"
      ]
    },
    { "name": "user", "permissions": ["inference:chat", "models:read"] }
  ],
  "bindings": [
    {
      "kind": "email",
      "role": "admin",
      "email": "owner@example.com"
    },
    {
      "kind": "email-domain",
      "role": "user",
      "domain": "example.com"
    }
  ],
  "defaultRole": null
}
```

Apply the policy, then test it with an identity before you rely on it. The
issuer is the one described above:

```bash
local-base --non-interactive --json access policy apply \
  --file ./localbase-access-policy.json
local-base --non-interactive --json access policy test \
  --issuer "$LOCALBASE_POLICY_ISSUER" \
  --subject "$TEST_SUBJECT" \
  --email owner@example.com
```

A valid policy must contain at least one binding whose role includes
`access:manage`, but LocalBase cannot prove that the bound identity belongs to
a current administrator. Test the intended administrator identity before
closing the current session. The local CLI remains available to an administrator who can access
the LocalBase data directory.

### Roles from an older version

A new version can add permissions, and roles don't get them by themselves. Since
nobody can grant what they don't hold, nobody may be able to add them in Admin.
For a role that held everything there was, Admin and `access policy show` list
the newer permissions it lacks. Someone who uses the computer that runs
LocalBase can add them:

```bash
local-base access policy show
local-base access policy grant admin
```

`grant` adds every permission newer than the role, or only those you name with
`--permissions`. Each grant is in the audit log.

LocalBase remembers, for each role, which permissions there were when it was
made and which it has held since. If it lacks any of those, someone limited it,
and nothing is offered for it. For a role saved before LocalBase kept this,
it can't tell a limit from age. It offers the later permissions
(`inference:decision`, `web:search`, `tools:manage`, `sessions:*` and `system:*`) only if the
role holds all the earlier ones. If you left them out on purpose, do nothing.

Going back to a version from before this takes
[a backup made there](upgrade.md#after-a-database-change), which brings its roles
back as they were.

## Provision browser users

After applying a policy, provision people by their provider-verified email and
the policy's role names. The command returns the configured `/app/login`
sign-in URL. Add `--send-email` to send that URL through the configured SMTP
server. Invitations do not mint a login token.

```bash
local-base --non-interactive --json access users invite \
  --email person@example.com \
  --roles user \
  --send-email
local-base --non-interactive --json access users list
local-base --non-interactive --json access users roles \
  --email person@example.com \
  --roles user,video-user
```

An invited user is pending until their provider returns that exact verified
email. LocalBase links the provider identity and activates the user in the same
authorization transaction. With several providers configured, add `--issuer` to
say which one the person will use. Disable a user to deny every browser
permission, including default, email, and email-domain roles. Enable or remove
users with `access users enable`, `access users disable`, and `access users remove`.

LocalBase compares addresses without regard to capitals from A to Z. Any other
letter must be exactly the one stored, which `access users list` and
`access policy show` print.

### When someone leaves

```bash
local-base access users remove --email person@example.com
```

This ends every session they have and any unused email link, and deletes their
tool servers. They stay out, whatever a binding or the default role says, until
you invite them again. A new invitation starts over, with only the roles it
names, and can only be claimed through the provider it names. Runs, files and
usage belong to the account someone signs in with, so they are there again only
if the same account at the provider claims it. With email links they aren't.

**API keys keep working when the person who made them is removed,** because
applications may depend on them. The command names the working keys this person
made or rotated, and those made with one of these keys, each with the command
that revokes it. Admin shows the same with a button. A key made by a version
that didn't record this is only counted: look through `local-base keys list`.
Someone may also have seen a key that another person made.

To end someone's sessions without removing them, for example after they lost a
device, use `access users sign-out --email person@example.com`, or "Sign out
everywhere" in Admin. It also works for someone who was never invited and signs
in through a binding or the default role. They can sign in again. Disabling
someone ends their sessions too.

With Cloudflare Access the session is Cloudflare's, so revoke it there as well.
LocalBase refuses a removed or disabled person at once in any case. If the
address goes to someone else, end the old session at Cloudflare **before** you
invite it again: until it ends, that session could claim the new invitation.

A binding or invitation made before any provider was configured names none, and
grants nothing until it does. With one provider configured, the next start gives
it to them. With several, LocalBase doesn't guess: the gateway starts, `local-base doctor`,
`local-base status` and the access page say how many are waiting, and you choose:

```bash
local-base --non-interactive --json access bindings adopt \
  --issuer https://identity.example.com
```

LocalBase refuses `access policy clear` while managed users exist. Remove the
users first if returning to provider-wide permissions is intentional.

## Create machine credentials

Give each application its own key and only the permissions it needs.

```bash
local-base --non-interactive --json keys create \
  --name reconciliation-worker \
  --scopes 'inference:chat,models:read'
```

The command returns the secret once. Store that value in the application's
secret manager. Key listings, scope changes, and revocation return metadata
only. Rotation returns a new secret once.

```bash
local-base --non-interactive --json keys list
local-base --non-interactive --json keys scopes key_ID \
  --scopes 'inference:chat,inference:embeddings,models:read'
local-base --non-interactive --json keys rotate key_ID
local-base --non-interactive --json keys revoke key_ID
```

The list says who made each key and who last rotated it: a person, another key,
or someone at this computer. Over the API and in Admin, a person's address is
shown only to callers with `access:read`.

Scope changes, rotation, and revocation apply to the next request without a
restart. Provider and access-policy changes require a restart.

Keys that administer LocalBase need explicit management scopes. Ordinary
inference keys do not receive them. Give a key only what its job needs. A key that
installs models for a deployment needs only this:

```bash
local-base --non-interactive --json keys create \
  --name model-installer \
  --scopes 'models:read,models:manage'
```

A key holding `access:manage`, `keys:manage` and `models:manage` together is an
admin key: it can change who has access to LocalBase, make other keys, and decide
what this computer downloads and runs. Create one only if a piece of automation
does all three, and keep it with that automation:

```bash
local-base --non-interactive --json keys create \
  --name automation-admin \
  --scopes 'access:read,access:manage,keys:read,keys:manage,models:read,models:manage'
```

Key creation is a bootstrap operation, not a replay-safe declaration. Names are
labels and are not unique. Do not run `keys create` on every deployment. Create
the key once, store its returned secret, and use its stable key ID for later
scope changes, rotation, or revocation.

## Configure LocalBase in CI

Keep provider settings in normal CI variables and provider secrets in the CI
secret store. Commit the access-policy JSON beside the deployment code. Run the
job on the target LocalBase host as the same user that owns its launchd or
systemd user service. A self-hosted runner or an SSH deployment step can do
this. Select the intended data directory with `LOCALBASE_ROOT`.

The job can then configure browser authentication without prompts:

```bash
set -eu

: "${LOCALBASE_ROOT:?required}"
: "${LOCALBASE_PUBLIC_ORIGIN:?required}"
: "${LOCALBASE_OIDC_ISSUER:?required}"
: "${LOCALBASE_OIDC_CLIENT_ID:?required}"
: "${LOCALBASE_OIDC_CLIENT_SECRET:?required}"

local-base --non-interactive --json access oidc add \
  --id company \
  --name "Company sign-in" \
  --issuer "$LOCALBASE_OIDC_ISSUER" \
  --client-id "$LOCALBASE_OIDC_CLIENT_ID" \
  --client-secret-env LOCALBASE_OIDC_CLIENT_SECRET \
  --origin "$LOCALBASE_PUBLIC_ORIGIN" \
  --permissions 'inference:chat,models:read'

local-base --non-interactive --json access policy apply \
  --file ./localbase-access-policy.json

local-base --non-interactive --json restart
curl --fail --silent --show-error \
  --retry 30 --retry-all-errors --retry-delay 1 --max-time 2 \
  http://127.0.0.1:2273/health/ready >/dev/null
```

`restart` returns when the service manager reports a running or starting
process. The bounded readiness request above is the deployment gate. Change
the URL when the persisted gateway listener uses a different loopback port.

Every finite `--json` command emits one JSON document to standard output and
uses exit code `0`, `1`, or `2` for success, operational failure, or invalid
input. Progress and diagnostics go to standard error.

## Administer through the gateway

The local CLI is the primary setup and recovery path. After authentication is
working, authorized callers can use the browser page at `/app/admin` or
the management endpoints:

- `GET` and `POST /_localbase/access-management`
- `GET` and `POST /_localbase/api-keys`

Direct provider management uses `upsert-oidc` and
`remove-registration`. Reads return every registration with client secrets
redacted, along with managed users and the configured role summaries. Managed
user mutations use `invite-user`, `replace-user-roles`, `enable-user`,
`disable-user`, `remove-user`, and `sign-out-user`. Invitations return the `/app/login` URL and
can send it through configured SMTP by setting `sendEmail` to `true`. They do
not mint a login token.

Email delivery management uses `configure-email-delivery`,
`test-email-delivery`, and `disable-email-delivery`. Reads expose only the SMTP
host, port, security mode, sender, and authentication kind. Passwords are never
returned. Email delivery changes are live and do not restart the gateway.

The gateway checks `access:read`, `access:manage`, `keys:read`, or
`keys:manage` for each operation. Provider responses omit client secrets.
API-key creation and rotation return a new secret once.

A caller can only hand out what it holds. A key or a signed-in person can grant
only permissions they hold, and can rotate, revoke or change only keys whose
permissions they all hold. A key with an expiry can't give anything a longer
life than it has. These refusals answer 403 with `exceeds_caller_permissions`
or `exceeds_caller_expiry`. A key can rotate or revoke itself; rotating returns
the only copy of the new secret. The local CLI is not bound by these rules, and
it is the way back if nobody is left who holds a permission.

The same applies to access management. A holder of `access:manage` can assign
only roles within what it holds, and can change only people, roles and bindings
within it. Inviting back someone who was removed also needs every permission that
bindings and the default role would return to them. Changing sign-in providers or email delivery needs every permission
a sign-in can grant, because they decide who proves to be whom.

Use `local-base access show --json` to inspect non-secret provider state. If a
provider is misconfigured, correct it with the local CLI and restart LocalBase.
`local-base access disable` removes browser sign-in entirely; it does not enable
anonymous browser access.
