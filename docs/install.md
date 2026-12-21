# Installing LocalBase

LocalBase is one binary with the UI built in. It downloads model runtimes and models when you ask for them, into its data directory (`~/.local/share/local-base` by default).

## What the checks verify

For a first install, the script and manual steps below compare the archive with `checksums.txt`. To verify where the files came from, check the GitHub build attestations for the archive and checksum list. For example, on Windows use

```powershell
gh attestation verify .\checksums.txt --repo timsexperiments/LocalBase
gh attestation verify .\local-base-windows-x64.zip --repo timsexperiments/LocalBase
```

The [built-in updater](upgrade-command.md) in Go and Effect release builds additionally verifies the maintainer's Ed25519 signature in `checksums.txt.sig` using the embedded public key `localbase-release-1`. First-install scripts do not perform this signature check. Older binaries without the key need a manual installation of a trusted release before they can verify future updates.

## Windows x64 preview

<!-- windows-download -->
Open [GitHub Releases](https://github.com/timsexperiments/LocalBase/releases) and look under **Assets** for `local-base-windows-x64.zip`. Older releases may have no Windows build. Download `checksums.txt` from the same release. The corresponding source is in `local-base-effect-source.tar.gz`.

The ZIP contains an unsigned executable. Windows may warn about the publisher or block the app. Keep security protections enabled. Install the [Visual C++ x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe) for the CPU backends.

In PowerShell, open the download folder and verify the archive before extracting it.

```powershell
$zip = "local-base-windows-x64.zip"
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash
if ((Get-Content .\checksums.txt) -notcontains "$hash  $zip") { throw "Missing or mismatched checksum" }
Expand-Archive $zip -DestinationPath .\LocalBase
cd .\LocalBase
.\local-base.exe init
.\local-base.exe serve --host 127.0.0.1
```

Open the one-time sign-in link from the terminal. Press Ctrl+C to stop. For background startup and updates see the [Windows guide](../effect/README.md#windows-x64-preview).

## Install script for macOS and Linux

The script verifies the archive against the release's `checksums.txt`, never uses sudo and installs to `~/.local/bin`. Read it before you run it:

```sh
curl -fsSLO https://github.com/timsexperiments/LocalBase/releases/latest/download/install.sh
less install.sh
sh install.sh
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOCALBASE_VARIANT` | `go` | Choose `go` or `effect` on macOS and Linux |
| `LOCALBASE_VERSION` | `latest` | Release to install, such as `0.2.0` |
| `LOCALBASE_INSTALL_DIR` | `~/.local/bin` | Where the binary goes |
| `LOCALBASE_LICENSE_DIR` | `~/.local/share/doc/local-base` | Where the license texts go |
| `LOCALBASE_RELEASE_URL` | GitHub releases | Download from this base URL instead |

## Effect preview on macOS and Linux

Choose a [release](https://github.com/timsexperiments/LocalBase/releases) that lists the Effect archive for your machine. Download its `install.sh` and review it. Older installers may ignore the variant setting. To try the preview without replacing your regular installation, run the following from the download directory.

```sh
LOCALBASE_VARIANT=effect \
  LOCALBASE_INSTALL_DIR="$HOME/.local/opt/local-base-effect/bin" \
  LOCALBASE_LICENSE_DIR="$HOME/.local/opt/local-base-effect/licenses" \
  sh install.sh
exe="$HOME/.local/opt/local-base-effect/bin/local-base"
root="$HOME/.local/share/local-base-effect"
"$exe" --root "$root" init
"$exe" --root "$root" serve --host 127.0.0.1 --port 2274
```

Repeat the same variant and directory settings for updates. The [Effect guide](../effect/README.md) covers telemetry, local builds and testing.

## Manual install and verification

Download an archive and `checksums.txt` from the [releases page](https://github.com/timsexperiments/LocalBase/releases).

| Platform | Archive |
| --- | --- |
| macOS, Apple Silicon | `local-base-macos-arm64.zip` |
| macOS, Intel | `local-base-macos-x64.zip` |
| Linux, x86-64 | `local-base-linux-x64.tar.gz` |
| Linux, ARM64 | `local-base-linux-arm64.tar.gz` |

See the [README](../README.md) for what each platform supports. Then verify and install:

```sh
shasum -a 256 -c --ignore-missing checksums.txt   # or: sha256sum -c --ignore-missing checksums.txt
gh attestation verify local-base-linux-x64.tar.gz --repo timsexperiments/LocalBase
tar -xzf local-base-linux-x64.tar.gz              # macOS: unzip local-base-macos-arm64.zip
mkdir -p ~/.local/bin
mv local-base-linux-x64 ~/.local/bin/local-base
```

For Effect, choose `local-base-effect-macos-arm64.zip`, `local-base-effect-macos-x64.zip`, `local-base-effect-linux-arm64.tar.gz` or `local-base-effect-linux-x64.tar.gz`. The executable inside has the same name as its Go counterpart. The release includes separate SPDX software bills of materials for Go (`local-base.spdx.json`) and Effect (`local-base-effect.spdx.json`).

## Homebrew

Releases include a formula, `local-base.rb`, generated from [`packaging/homebrew/local-base.rb.tmpl`](../packaging/homebrew/local-base.rb.tmpl). There is no published tap yet. A maintainer has to create one, such as `timsexperiments/homebrew-tap`, and commit that file to it. The formula has passed a Ruby syntax check only, not `brew audit` or a real install.

## Running as a service

`local-base start` installs, enables and starts a per-user service. It needs no root. `local-base stop`, `restart` and `status` manage it, and `local-base logs` reads its logs.

| Platform | Manager | Where it lives |
| --- | --- | --- |
| macOS | launchd | a LaunchAgent named `com.localbase.gateway.<hash>` |
| Windows x64 | Task Scheduler | Per-user task at sign-in, managed by the compiled executable |
| Linux | systemd `--user` | `~/.config/systemd/user/local-base-gateway-<hash>.service` |

The hash comes from the data directory, so separate roots get separate services.

On Linux a user service stops when you log out, unless lingering is on:

```sh
loginctl enable-linger "$USER"
```

Output goes to the user journal (`journalctl --user -u 'local-base-gateway-*'`). To run without a service manager, use `local-base serve`.

**Linux status:** the install script, archives and `serve` pass in CI on Ubuntu x86-64 and ARM64. **`local-base start` and the service flow are untested on a real host.** They last passed on 2026-10-21 in a disposable Debian container (`test/platform/systemd-check.sh`).

## Uninstall

```sh
local-base stop
local-base uninstall --yes                     # removes the service and the data directory
rm -f ~/.local/bin/local-base ~/.local/bin/local-base.previous
rm -rf ~/.local/share/doc/local-base
```

**`uninstall` deletes all LocalBase data, including downloaded models, API keys and custom voices.** To keep the data, run only `local-base stop` and remove the binary. Chat history lives in your browser and isn't affected.

`uninstall` also removes this root's private read copies left by interrupted reads, from your cache and temp folders. It leaves copies a running command still holds, and other roots' copies.

## Signing setup for maintainers

On version tags, `.github/workflows/release.yml` signs and notarizes the Go and Effect macOS executables. It creates a draft with build attestations. The Apple signing job needs these repository secrets.

| Secret | What it holds |
| --- | --- |
| `APPLE_CERTIFICATE` | Developer ID Application certificate, as a base64-encoded `.p12` |
| `APPLE_CERTIFICATE_PASS` | Password of that `.p12` |
| `APPLE_ID` | Apple ID used for notarization |
| `APPLE_ID_PASSWORD` | App-specific password for that Apple ID |
| `APPLE_TEAM_ID` | Apple developer team ID |

Pull requests build unsigned artifacts and publish nothing. The Ed25519 release key stays with the maintainer. Follow the [release checklist](https://github.com/timsexperiments/LocalBase/blob/main/docs/release-checklist.md) to review the draft, sign its checksum list locally and attach the signature before publishing. Apple notarization and Windows Authenticode are separate from this step.
