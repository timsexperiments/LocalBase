# The upgrade command

```bash
local-base upgrade --check      # compare versions without installing
local-base upgrade              # review and confirm a verified upgrade
local-base upgrade rollback     # restore a saved previous executable
```

Only a command you run installs an update. On Windows, use `.\local-base.exe` in place of `local-base`. For non-interactive installation, supply `--yes` after reviewing the target. The flag confirms replacement and leaves all signature checks in place.

Go and Effect release builds trust the Ed25519 public key `localbase-release-1`. To upgrade in place, the target release must have a matching archive and a valid `checksums.txt.sig`. Older installations without the key need a [manual update](upgrade.md#manual-upgrade) to a trusted build. The first signed release enables upgrades to later signed versions.

Rehearsals used disposable services and test keys. An upgrade between two signed public releases and rollback on a long-lived installation still need verification.

## Checking for a newer version

`local-base upgrade --check` works any time, enables nothing and writes nothing. It makes one request:

```text
GET https://api.github.com/repos/timsexperiments/LocalBase/releases/latest
```

It sends `Accept` and `User-Agent: local-base`, and nothing about your computer: no version, machine id, usage or token. The comparison happens on your computer. GitHub still sees your IP address and the time, as with any request.

**A daily check is available, and off by default:**

```bash
local-base upgrade check-updates on
```

On, the gateway makes that same request at most once in 24 hours, and Settings says when a newer version exists. GitHub limits unauthenticated requests, so a failure stays quiet, blocks nothing, and waits for the next day. It never installs anything.

## What an upgrade will do

The updater selects the current implementation and architecture. A Unix Effect installation requests a `local-base-effect-*` archive. The Windows preview requests `local-base-windows-x64.zip`. An update does not switch between Go and Effect.

1. **It checks first, and changes nothing if it refuses:** a development build, a Homebrew install (`brew upgrade local-base`), a directory it can't write, a gateway running in the foreground (stop it first), or a service using a different binary.
2. **If the gateway is busy, it stops and tells you,** with two ways on: `--wait <seconds>` waits for its work to finish, up to 600 s, and `--force` goes ahead and cuts it.
3. **It refuses an older release** unless you pass `--allow-downgrade`.
4. **It verifies what it downloads:** the release's signature over `checksums.txt` first, then the archive against that file, then the binary again immediately before using it. There is no flag to skip this.
5. **It stops the old gateway** and confirms it and its backends are gone. If something survives, it brings the old version back and refuses.
6. **It keeps the old binary** as `local-base.previous` on Unix or `local-base.exe.previous.exe` on Windows and replaces it by rename.
7. **It restarts through the service manager, and runs `local-base smoke`.**

If the new version doesn't start, it goes back automatically. If it starts but smoke fails, the new version stays, because smoke can fail for reasons of its own, such as no model installed. It prints what failed and how to go back.

With no gateway on the root, it only replaces the binary, and tells you how to start one.

## Going back

```bash
local-base upgrade rollback
```

Rollback requires a previous executable beside the installed one. The Unix installer also preserves `local-base.previous` on replacement. On Windows the updater uses `local-base.exe.previous.exe`. A fresh installation has no previous version.

The version it replaces becomes `.previous`, so this can be undone the same way. If the new binary won't run at all, this needs nothing from it:

```bash
mv ~/.local/bin/local-base.previous ~/.local/bin/local-base && local-base restart
```

Going back is a binary swap, so it is safe unless a release changed the database in a way an older version can't read. The changelog calls those out. If the older version won't start, rollback brings the newer one back and says so.

## What the signature protects against

The updater verifies `checksums.txt.sig` against the exact bytes of `checksums.txt`, then matches the requested archive to its SHA-256 entry. A changed checksum list or archive fails verification. The signature does not prove the build is free of defects or protect against a compromised signing key. It is independent of Apple notarization and Windows publisher trust.

If the key is lost or compromised, follow the maintainer's verified recovery instructions. An old client cannot learn about revocation on its own. You may need a manual installation from an independently verified release.

## Limits

- **Only one version back.** Each upgrade replaces `local-base.previous`.
- **Room:** 512 MiB free beside the binary. A release archive over 512 MiB is refused.
- **Waiting:** `--wait` goes up to 600 s. A restarted gateway gets 90 s to answer ready.
- **Going back can't undo a database change** that an older version can't read. See above.

## Privacy

The check and the download go to GitHub, which sees your IP address and the time. Neither sends your version, a machine id, usage or a token, and the daily check is off unless you turn it on.

To ask a running gateway how busy it is, `upgrade` creates a temporary API key that can only list models, and deletes it right after. If that delete fails, it names the key and how to revoke it. The key expires within a day regardless.

## Troubleshooting

| It says | What to do |
| --- | --- |
| `signature verification required: this build has no release signing key…` | Install a trusted current release manually. `--check` still works |
| Missing signature, invalid signature or checksum mismatch | Stop. Check the official release and report the mismatch. Do not bypass verification |
| `There is no previous version to go back to.` | There is no `local-base.previous`, because no upgrade has run from this install |
| `This is a development build…` | A build from source has nothing to upgrade from. Rebuild it, or use the installer |
| `This was installed by Homebrew.` | Run `brew upgrade local-base` |
| `A gateway is running on this root in the foreground.` | Stop it first, because `upgrade` can't restart what it didn't start |
| `The service on this root runs <path>, not this binary…` | Run `upgrade` from the binary the service runs |
| `Cannot write in <directory>…` | Run it as the user who owns the binary |
| `There is not enough room beside <binary>…` | Free up 512 MiB there |
| `The gateway is busy: …` or `still busy after waiting` | Try `--wait <seconds>`, or `--force` to cut that work |
| `could not reach GitHub` or `GitHub answered HTTP 403` | Check your connection. GitHub limits requests without a token, so if it's that, try again later |
