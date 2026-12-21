# Upgrading and rolling back

Back up the data you need before upgrading. The [backup command](backup.md) exports settings and may include secrets. Keep it encrypted. If you need a full rollback, also preserve a consistent copy of the stopped gateway's data directory and the current executable.

## Signed updates

Run `local-base upgrade --check` to check for a new release. On a release build that trusts `localbase-release-1`, use [`local-base upgrade`](upgrade-command.md) to download the matching Go or Effect archive. It verifies the signature on the checksum list and checks the archive before replacement. Use `local-base upgrade rollback` to restore the previous binary when available.

The first signed release needs to be installed manually on older builds without the key. If an expected signature is missing or invalid, stop and check the release with the maintainer. A manual installation does not resolve an unexpected verification failure.

## Manual upgrade

For Windows, stop the gateway, keep a copy of the previous executable and use the [verified ZIP](install.md#windows-x64-preview). For the Unix Effect preview, repeat the [Effect install command](install.md#effect-preview-on-macos-and-linux) with the same directories and variant. Omitting the variant selects Go.

For the default Go build, run the [install script](install.md) again, then apply the new binary:

```sh
sh install.sh
local-base restart
local-base status
local-base smoke      # optional: sends a real request, so it needs a model installed
```

The script replaces the binary by rename and keeps the old one as `~/.local/bin/local-base.previous`. **Always replace the binary by rename, not by copying over it.** macOS caches code signatures per inode, so an in-place copy can make the kernel kill the binary on every run.

`restart` also rewrites the service definition, so prefer it to `launchctl kickstart` or `systemctl --user restart`.

**A change from 0.2.0:** activating a model no longer writes environment and `serve` flag overrides into the saved configuration, which was a bug. If you set an override once, removed it, and relied on it staying in effect, the gateway uses the saved value at its next start instead, so set what you want with `local-base configure`. Values an older version already saved stay saved.

**A change from 0.2.0 for anyone reading logs or traces:** requests to `/_localbase/computer-name`, `default-chat-models`, `default-model`, `host`, `local-sessions`, `placement-state`, `runs`, `runs/{rest}`, `update`, `usage`, `voices/` and `/openapi.json` were labelled `unmatched-route`, and now carry their real route.

## Roll back

If the built-in rollback command is unavailable on macOS or Linux, the following example restores the previous executable from the default installer directory. Check compatibility first. Stop the gateway and preserve any unfinished runs you need.

```sh
local-base stop
mv -f ~/.local/bin/local-base.previous ~/.local/bin/local-base
local-base start
```

Use your own install directory and data root if you changed them.

**Review saved runs.** `<root>/runs/` holds checkpoints of detached runs, including model output in plaintext (directory 0700, files 0600). A build with detached runs deletes them on its own, but older binaries ignore that directory, so they would stay on disk until a newer build starts again.

If the gateway refuses to open the database and names a file ending in `-wal-owner`, stop and check which process owns the root. Preserve the database and its sidecar files before recovery. The built-in rollback handles the ownership record when reverting to an older version.

**What a rollback loses:** runs in flight die, and features the older binary lacks stop being available. Pages it doesn't have, such as `/app/studio/*`, return errors, so bookmarks to them break.

## Database compatibility

Within the Go releases so far, rollback is a binary swap:

- The Go schema version (`go_schema`) is 1, and the drizzle migration journal matches 0.1.0's.
- Go-only tables (`imported_models`, `model_backend_selections`, `go_settings`, `model_placements`) stay in place, unused, after a rollback, and are used again when you return.
- Back up the data directory's `local-base.db` before any upgrade you can't afford to redo.

This was drilled on a scratch root with the Go 0.2.0 tree, an earlier Go build and the TypeScript 0.1.0 binary: each served `/health` and `/v1/models` on the same database. That drill requested no inference. A rollback on a copy of a long-lived install from this exact tree hasn't been rehearsed.

### Rolling back to the TypeScript 0.1.0 binary

**The legacy 0.1.0 UI has a permissions gap.** Browser users may see models and run inference beyond their configured permissions. Keep that UI private and restrict sign-in at the identity provider. The Effect preview is a separate implementation.

The legacy binary starts on the same database only if the active models' files are installed; otherwise it refuses to start. It also lacks everything added in Go, including the fit-aware default model, imports and backend selection, placement, detached runs and the studios. Its data stays in place for your return.
