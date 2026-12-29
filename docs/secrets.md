# Where secrets live

**Nothing is encrypted at rest.** The protection is file permissions: a data directory is private to the account that runs LocalBase, with directories at 0700 and files at 0600. Anyone who can read as that account can read these.

| Secret | Where | Stored as |
| --- | --- | --- |
| Hugging Face token | `local-base.db` | Plain text |
| OTLP headers | `local-base.db` | Plain text |
| Secrets for people's [tool servers](tools.md) | `local-base.db` | Plain text. A key written into a server's address counts as part of the address, not as a secret |
| API keys | `local-base.db` | SHA-256 only. The key is shown once and can't be recovered |
| Browser sessions, magic links | `local-base.db` | SHA-256 of the token only |
| OIDC client secret | `ui-access.json` | Plain text |
| SMTP password | `email-delivery.json` | Plain text |
| Auth-profile header values, for private downloads | `credentials/auth-profiles.json` | Plain text |
| CSRF key | `runtime/ui-csrf.key` | Raw key |
| Instance and service tokens | `runtime/gateway.lock/owner.json`. The service token is also in `service/manifest.json` and the launchd plist or systemd unit | Plain text |

**Copies of the database hold all of its plain-text secrets.** That includes any [backup](backup.md) you make, so protect them the same way.

## What the permissions don't protect against

- The same account, or root.
- A backup of the disk.

## If the permissions are loosened

`serve` makes the files private again when it starts, except under `models/` and `bin/`, which hold no secrets. If it can't, it logs `root.permissions-failed`.

It won't start if another account could have changed something that decides who can sign in or what runs, such as the database or `ui-access.json`. The message gives the command that fixes it.
