# Upgrading and rolling back

```sh
local-base upgrade --check      # is there a newer version? Installs nothing
local-base upgrade              # download it, verify it and install it
local-base upgrade rollback     # go back to the version before, unless the database changed
```

On Windows, use `.\local-base.exe` in place of `local-base`. Only a command you run installs an update.

**Make a [backup](backup.md) first,** with a password, so that it holds your secrets too. Some versions change the database, and the [changelog](../CHANGELOG.md) says which. After one of those, a backup made before it is the only way back.

## What an upgrade does

1. **It checks first, and changes nothing if it refuses:** a build from source, a Homebrew install, a directory it can't write, a gateway running in the foreground (stop it first), or a service that uses a different executable.
2. **If the gateway is busy, it stops and tells you.** `--wait <seconds>` waits for the work to finish, up to 600 seconds. `--force` goes ahead and cuts it. It looks again after the download, just before it stops the gateway.
3. **It refuses an older release** unless you pass `--allow-downgrade`.
4. **It verifies the download:** the release's signature over `checksums.txt`, then the archive against that list, then the executable again just before using it. Nothing skips this.
5. **It stops the old gateway** and confirms that it and its backends are gone.
6. **It keeps the old executable** beside the new one, as `local-base.previous` (`local-base.exe.previous.exe` on Windows).
7. **It restarts the service and runs `local-base smoke`,** which sends one real request. It skips the request if the default chat model isn't installed.

If the new version doesn't start, the old one comes back by itself. That can take 90 seconds, which is how long a restarted gateway gets to answer. The version that failed becomes the previous one, so don't run `rollback` after that. If it starts but the smoke test fails, it stays, because that can fail for its own reasons, such as too little free memory. It prints what failed and how to go back. The old one can't come back by itself once the new one has changed the database, so then you need the backup.

Without a gateway, it only replaces the executable. For use in a script, add `--yes`.

You need 512 MiB free beside the executable.

## If it is interrupted

- **During the download,** Ctrl-C ends it and nothing changes. A download that receives nothing for 60 seconds ends by itself. `LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS` changes that.
- **While it replaces the executable and restarts the gateway,** Ctrl-C or a closed terminal doesn't stop it. It finishes first, so the gateway isn't left stopped.
- **If the process is killed,** the executable is either the old version or the new one, and works. The gateway may be stopped. Run `local-base upgrade` again, which finishes the upgrade or starts the gateway if it is already up to date. `local-base start` works too.

## What has been tested

`make rehearse` upgrades between compiled builds signed with a test key. It covers bad releases and going back. On a Mac it also uses a real launchd service, and covers a killed upgrade and a version that can't start.

**Not tested:** an upgrade between two signed public releases, which hasn't happened yet, one interrupted by a power cut or a restart of the computer, and one with a real Linux or Windows service.

## Going back

`local-base upgrade rollback` swaps in the previous executable. The one it replaces becomes the previous one, so you can undo it the same way. Only one version back is kept.

If the new executable won't run at all, swap it by hand:

```sh
mv ~/.local/bin/local-base.previous ~/.local/bin/local-base
local-base restart
```

### After a database change

An older version refuses a database that a newer one has changed. `rollback` can't undo the change: the older version doesn't start, so it brings the newer one back and says so. To go back, use the older version to restore a backup made before the upgrade. **Everything set since that backup is lost,** and a key revoked or a person removed since then comes back, so check both afterwards.

```sh
local-base stop
mv ~/.local/bin/local-base.previous ~/.local/bin/local-base
local-base restore --replace <backup>
local-base start
```

Restore with the older version, not the newer one, which would change the database again.

**If you put back only the database, not a LocalBase backup,** the older version can't read what this version encrypted in `ui-access.json`, `email-delivery.json` and `credentials/auth-profiles.json`. That happens 10 minutes after the gateway first starts with the new version, or when you save one of them. Set up that sign-in provider, email delivery or download profile again. The key stays where it is, for when you upgrade again.

Runs in progress stop when the gateway does.

## Manual upgrade

Run the [install script](install.md) again, then `local-base restart`. It keeps the old executable as `local-base.previous`. On Windows, stop the gateway and extract the new ZIP over the old one.

**Replace the executable by renaming, not by copying over it.** macOS caches code signatures for each file, so a copy over the old one can make it kill the program every time it runs.

## Being told about new versions

`--check` makes one request to `api.github.com` for the latest release, and compares versions on your computer. It sends nothing about you or your computer. GitHub still sees your IP address.

A daily check is available, and off by default. When it is on, Settings says when a newer version exists. It never installs anything.

```sh
local-base upgrade check-updates on
```

## What the signature protects

The updater accepts a release only if the maintainer's Ed25519 key, `localbase-release-1`, signed its checksum list. A changed list or archive fails. The signature doesn't prove a build is free of defects, and it can't help if the key itself is stolen. It is separate from Apple notarization.

If an expected signature is missing or wrong, stop and [report it](../SECURITY.md). Installing by hand doesn't fix that. If the key is ever lost or replaced, an older version can't find out by itself, and you will need to install a trusted release by hand.

## Troubleshooting

| It says | What to do |
| --- | --- |
| `There is no previous version to go back to.` | There is no `local-base.previous`, because this installation hasn't been upgraded |
| `This is a development build…` | A build from source has no release to upgrade from. Rebuild it, or use the installer |
| `A gateway is running on this root in the foreground.` | Stop it first. `upgrade` can't restart what it didn't start |
| `The service on this root runs <path>, not this binary…` | Run `upgrade` from the executable the service runs |
| `Cannot write in <directory>…` | Run it as the user who owns the executable |
| `There is not enough room beside <binary>…` | Free up 512 MiB there |
| `The gateway is busy: …` | Try `--wait <seconds>`, or `--force` to cut that work |
| `the server sent nothing for …` | The download stalled. Nothing was changed. Try again |
| `could not reach GitHub` or `GitHub answered HTTP 403` | Check your connection. GitHub limits requests, so it may work later |
| A missing or invalid signature, or a checksum mismatch | Stop and report it. Don't work around it |

While it asks a running gateway how busy it is, `upgrade` uses a temporary API key that can only list models. It deletes the key right after. If that fails, it names the key and how to revoke it, and the key expires within a day.
