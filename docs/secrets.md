# Where secrets live

LocalBase encrypts the secrets it stores, with a key it keeps outside the data directory. There is nothing to set up.

**This protects copies of the data directory or its database:** one on another disk, in a synced folder or attached to a bug report. **It doesn't protect against software that runs as your account.** LocalBase starts with nobody present, so whatever runs as you can read the key as LocalBase does. So can root.

| Secret | Where | Stored as |
| --- | --- | --- |
| Hugging Face token | `local-base.db` | Encrypted |
| OTLP headers | `local-base.db` | Encrypted |
| Secrets for people's [tool servers](tools.md) | `local-base.db` | Encrypted. A key written into a server's address counts as part of the address, not as a secret |
| OIDC client secret | `ui-access.json` | Encrypted |
| SMTP password | `email-delivery.json` | Encrypted |
| Auth-profile header values, for private downloads | `credentials/auth-profiles.json` | Encrypted |
| API keys | `local-base.db` | SHA-256 only. The key is shown once and can't be recovered |
| Browser sessions, magic links | `local-base.db` | SHA-256 of the token only |
| CSRF key | `runtime/ui-csrf.key` | Raw key, of use only with this gateway |
| Instance and service tokens | `runtime/gateway.lock/owner.json`. The service token is also in `service/manifest.json` and the launchd plist or systemd unit | Plain text. They only prove to the CLI which gateway is answering |
| `OTEL_*` variables set when the service was installed | The launchd plist, the systemd unit, or `service/` on Windows | Plain text |

**A [backup](backup.md) holds the secrets as plain text,** so that it works on another computer. Protect it as you would the key.

The files are also private to the account that runs LocalBase: directories at 0700 and files at 0600.

## The key

| System | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/LocalBase/keys/` |
| Linux | `~/.local/state/local-base/keys/` |
| Windows | `%LOCALAPPDATA%\LocalBase\keys\` |

Each data directory gets a key of its own the first time it stores a secret. `encryption.json` in the data directory says which, by an id that gives nothing away. LocalBase never replaces or deletes a key, and `uninstall` says where it left one.

**A copy of your whole home folder or disk holds both the key and the data.** To keep them apart, leave the key's folder out of one of the copies.

**To move the data directory to another computer,** make a [backup](backup.md) and restore it there. A copy of the directory alone can't open its secrets.

### In a container

Mount a folder for the key, apart from the data, and name a file in it:

```sh
docker run -v localbase-data:/data -v localbase-key:/keys \
  -e LOCALBASE_ROOT=/data -e LOCALBASE_SECRETS_KEY_FILE=/keys/localbase.key …
```

LocalBase makes the file if it isn't there. It can also be one you made, such as a Docker or Kubernetes secret: 32 random bytes in base64, from `openssl rand -base64 32`. Several data directories may share it.

Without that, a container whose data is on a volume would lose its key when it is replaced. LocalBase then makes no key, keeps what it had as it was, and refuses new secrets with a message that says what to do.

## If the key is lost

Everything else keeps working. Secrets that can't be decrypted aren't used, and new ones are refused, so nothing is overwritten.

```sh
local-base secrets status    # what is wrong, and which secrets it affects
local-base secrets forget    # give up those that can't be read
```

**If you can, put the key back** where the message says, and restart the gateway. If it is gone for good, `secrets forget --yes` deletes what can't be read, and lists how to enter each again. It removes a sign-in provider, email delivery or download profile whole, because none works without its secret. Restoring a [backup](backup.md) also brings the secrets back.

## Data from before secrets were encrypted

The first start of this version, or its first command that changes something, encrypts the secrets in the database and rewrites the file, so its unused parts don't keep the old text. If it is interrupted, the next one goes on from there.

The three JSON files are encrypted once a gateway has run for 10 minutes, or when you save one. Until then an [updater can still go back](upgrade.md#after-a-database-change) to the version before.

**Old copies stay as they were:** backups, `.before-restore-…` folders, disk snapshots, and blocks the disk hasn't reused. If one of them may have been read, replace the secrets themselves.

## If the permissions are loosened

`serve` makes the files private again when it starts, except under `models/` and `bin/`, which hold no secrets. If it can't, it logs `root.permissions-failed`. A key that other accounts can reach isn't used until you fix that, and the message gives the command.

It won't start if another account could have changed something that decides who can sign in or what runs, such as the database or `ui-access.json`. The message gives the command that fixes it.
