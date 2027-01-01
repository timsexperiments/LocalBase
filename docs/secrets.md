# Where secrets live

LocalBase encrypts the secrets it stores, with a key it keeps outside the data directory. There is nothing to set up.

**This protects copies of the data directory or its database:** one on another disk, in a synced folder or attached to a bug report. **It doesn't protect against software that runs as your account.** LocalBase starts with nobody present, so whatever runs as you can read the key as LocalBase does. So can root.

| Secret | Where | Stored as |
| --- | --- | --- |
| Hugging Face token | `local-base.db` | Encrypted |
| OTLP headers | `local-base.db` | Encrypted |
| Secrets for people's [tool servers](tools.md) | `local-base.db` | Encrypted. A key written into a server's address counts as part of the address, not as a secret |
| Key for a [search service](web-search.md#use-another-search-service) | `local-base.db` | Encrypted. A key written into the service's address counts as part of the address, not as a secret |
| A key written into the address of the OTLP endpoint | `local-base.db` | Plain text. Put it in the headers instead, if the collector takes it there |
| OIDC client secret | `ui-access.json` | Encrypted |
| SMTP password | `email-delivery.json` | Encrypted |
| Auth-profile header values, for private downloads | `credentials/auth-profiles.json` | Encrypted |
| API keys | `local-base.db` | SHA-256 only. The key is shown once and can't be recovered |
| Browser sessions, magic links | `local-base.db` | SHA-256 of the token only |
| CSRF key | `runtime/ui-csrf.key` | Raw key, of use only with this gateway |
| Instance and service tokens | `runtime/gateway.json`. The service token is also in `service/manifest.json` and the launchd plist or systemd unit | Plain text. They only prove to the CLI which gateway is answering |
| `OTEL_*` variables set when the service was installed | The launchd plist, the systemd unit, or `service/` on Windows | Plain text |

**A [backup](backup.md) with a password holds the secrets too,** encrypted with that password, so that it works on another computer. Without one it leaves them out, unless you ask for them as plain text. It never holds the key.

The files are also private to the account that runs LocalBase: directories at 0700 and files at 0600.

## The key

| System | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/LocalBase/keys/` |
| Linux | `~/.local/state/local-base/keys/` |
| Windows | `%LOCALAPPDATA%\LocalBase\keys\` |

Each data directory gets a key of its own the first time it stores a secret. `encryption.json` in the data directory says which, by an id that gives nothing away, and where its file was. LocalBase never replaces or deletes a key, and `uninstall` says where it left one.

**A copy of your whole home folder or disk holds both the key and the data.** To keep them apart, leave the key's folder out of one of the copies.

**To move the data directory to another computer,** make a [backup](backup.md) with a password and restore it there. A copy of the directory alone can't open its secrets.

### In a container

Mount a folder for the key, apart from the data, and name a file in it:

```sh
docker run -v localbase-data:/data -v localbase-key:/keys \
  -e LOCALBASE_ROOT=/data -e LOCALBASE_SECRETS_KEY_FILE=/keys/localbase.key …
```

LocalBase makes the file if it isn't there. It can also be one you made, such as a Docker or Kubernetes secret: 32 random bytes in base64, from `openssl rand -base64 32`. Several data directories may share it, but then each can open the others' secrets if one is copied into it, so give each its own file unless you trust them alike.

Without that, a container whose data is on a volume would lose its key when it is replaced. LocalBase then makes no key, keeps what it had as it was, and refuses new secrets with a message that says what to do.

## If the key is lost

Everything else keeps working. Secrets that can't be decrypted aren't used, and new ones are refused, so nothing is overwritten. LocalBase makes a new key only when nothing in the data directory is encrypted. Then it doesn't matter what became of the old one, which stays where it is. A settings file that can't be read counts as encrypted, and so does a broken one with an encrypted value in its text. The message names it, and saving those settings again repairs it.

```sh
local-base secrets status    # what is wrong, and which secrets it affects
local-base secrets forget    # give up those that can't be read
```

**Look for the key first.** LocalBase looks in the home folder that `HOME` names, so another user, `sudo` or a changed `HOME` looks in the wrong place. The message says where the key should be, and where it was if that is somewhere else. Put it back there, or fix its permissions, and restart the gateway.

If it is gone for good, `secrets forget --yes` deletes what can't be read, and lists how to enter each again. It deletes nothing while a key is there that only can't be used, is still where it last was, or is behind a link to something that is away, such as a disk that isn't mounted. It removes a sign-in provider, email delivery or download profile whole, because none works without its secret. Restoring a [backup](backup.md) that holds the secrets also brings them back.

## Data from before secrets were encrypted

The first start of this version, or its first command that changes something, encrypts the secrets in the database and rewrites the file, so its unused parts don't keep the old text. If it is interrupted, the next one goes on from there.

The three JSON files are encrypted 10 minutes after the gateway's first start with this version, or when you save one. If that fails, the log and `secrets status` say why, and the gateway tries again every hour. Until then an [updater can still go back](upgrade.md#after-a-database-change) to the version before.

**If a gateway from before is still running,** nothing is encrypted and new secrets are refused until it restarts, because it couldn't read them. Run `local-base restart`, or stop it yourself if you started it with `serve`.

**If no key can be made,** the secrets stay as text and keep working. The gateway's log, `doctor` and `secrets status` say why.

**Old copies stay as they were:** backups, `.before-restore-…` folders, copies of the database that an interrupted read left in the cache folder (`doctor` names them), disk snapshots, and blocks the disk hasn't reused. If one of them may have been read, replace the secrets themselves.

## If the permissions are loosened

`serve` makes the files private again when it starts, except under `models/` and `bin/`, which hold no secrets. If it can't, it logs `root.permissions-failed`. A key that other accounts can reach isn't used until you fix that, and the message gives the command. On macOS and Linux that means its owner and mode: access lists, such as one set with `chmod +a`, aren't looked at.

It won't start if another account could have changed something that decides who can sign in or what runs, such as the database or `ui-access.json`. The message gives the command that fixes it.
