# Installing LocalBase

LocalBase is one executable with the web interface built in. It downloads models and runtimes when you ask for them, into its data directory.

Check [what runs where](platforms.md) first.

## macOS and Linux

The script checks the archive against the release's `checksums.txt`, and the maintainer's signature over that list [if your computer can](#the-release-signature). It never uses sudo and installs to `~/.local/bin`. Read it before you run it:

```sh
curl --proto '=https' --tlsv1.2 -fsSLO https://github.com/timsexperiments/LocalBase/releases/latest/download/install.sh
less install.sh
sh install.sh
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOCALBASE_VERSION` | `latest` | Release to install, such as `0.0.1`. Nothing is installed if another version is served |
| `LOCALBASE_INSTALL_DIR` | `~/.local/bin` | Where the executable goes |
| `LOCALBASE_LICENSE_DIR` | `~/.local/share/doc/local-base` | Where the license texts go |
| `LOCALBASE_RELEASE_URL` | GitHub releases | Download from this base URL instead: `https://`, `file://`, or `http://` on this computer |
| `LOCALBASE_SIGNATURE` | `check` | `require` or `skip` the [release signature](#the-release-signature) |

Then follow the [quickstart](../README.md#quickstart).

### What Linux needs

The installer needs `curl`, `tar`, `gzip` and `awk`. The service needs systemd. The models need some libraries that small and server installs leave out:

| For | Debian and Ubuntu | Fedora |
| --- | --- | --- |
| Chat, embeddings, decisions and transcription | `libgomp1` | `libgomp` |
| Images and Qwen3 speech | `libgomp1 libvulkan1` and a Vulkan driver | `libgomp vulkan-loader` and a Vulkan driver |

The oldest systems they run on have glibc 2.34 and GCC 12's libstdc++, such as Ubuntu 22.04 and Debian 12. With a Vulkan driver, chat and transcription can use the GPU too.

`mesa-vulkan-drivers` is the Vulkan driver for AMD and Intel GPUs. NVIDIA's driver brings its own, which some distributions package apart. Without it, chat, embedding and transcription models run on the CPU, and the log and `local-base doctor` say so, as does `local-base models placement <id>` for a chat model. Restart LocalBase after installing the driver. `local-base doctor` says when `libgomp` is missing, and `local-base models backend <id>` says why a model has nothing to run it.

This is for x86-64. On ARM64, LocalBase [only has a runtime for transcription](platforms.md).

### Install by hand

Download the archive for your computer and `checksums.txt` from the [releases page](https://github.com/timsexperiments/LocalBase/releases).

| Computer | Archive |
| --- | --- |
| macOS, Apple Silicon | `local-base-macos-arm64.zip` |
| macOS, Intel | `local-base-macos-x64.zip` |
| Linux, x86-64 | `local-base-linux-x64.tar.gz` |
| Linux, ARM64 | `local-base-linux-arm64.tar.gz` |

```sh
shasum -a 256 -c --ignore-missing checksums.txt   # or: sha256sum -c --ignore-missing checksums.txt
tar -xzf local-base-linux-x64.tar.gz              # macOS: unzip local-base-macos-arm64.zip
mkdir -p ~/.local/bin
mv local-base-linux-x64 ~/.local/bin/local-base
```

There is no Homebrew tap yet.

## Windows x64 preview

<!-- windows-download -->
Open [GitHub Releases](https://github.com/timsexperiments/LocalBase/releases) and download `local-base-windows-x64.zip` and `checksums.txt` from the same release. Older releases may have no Windows build.

**The executable is unsigned.** Windows may warn about the publisher or block it, and company policy may too. Leave those protections on.

1. Install the [Visual C++ x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe). Without it, llama-server can exit with status 53.
2. In PowerShell, open the download folder, verify the archive and extract it to a permanent, private folder:

   ```powershell
   $zip = "local-base-windows-x64.zip"
   $hash = (Get-FileHash $zip -Algorithm SHA256).Hash
   if ((Get-Content .\checksums.txt) -notcontains "$hash  $zip") { throw "Missing or mismatched checksum" }
   Expand-Archive $zip -DestinationPath "$env:LOCALAPPDATA\Programs\LocalBase"
   cd "$env:LOCALAPPDATA\Programs\LocalBase"
   ```

3. Start it, and open the sign-in link it prints:

   ```powershell
   .\local-base.exe serve
   ```

Press Ctrl+C to stop. To run in the background instead, use `.\local-base.exe start`, which also starts it whenever you sign in to Windows. `stop` turns that off. Keep the executable in the same folder.

Data goes in `%LOCALAPPDATA%\LocalBase\data`. If you choose another place with `--root`, use a local NTFS drive that only your account, SYSTEM and Administrators can access.

**What it has runtimes for:** chat, embeddings, transcription and image generation on the CPU, and Kokoro speech from imported weights with a matching voice. Nobody has [tried them on a real Windows computer](platforms.md) yet. **NVIDIA is experimental** and unverified on real hardware. It needs driver 551.61 or later, and you choose it for each model with `models backend <id> --set llama.cpp-cuda` or `--set stable-diffusion.cpp-cuda`. Video needs NVIDIA and [experimental models](video-qualification.md) turned on.

## Verify where a download came from

The steps above compare the archive with `checksums.txt`, which came from the same place. To check that GitHub built both from this repository, use the [GitHub CLI](https://cli.github.com):

```sh
gh attestation verify checksums.txt --repo timsexperiments/LocalBase
gh attestation verify local-base-macos-arm64.zip --repo timsexperiments/LocalBase
```

### The release signature

Each release also carries `checksums.txt.sig`, the maintainer's Ed25519 signature. The [built-in updater](upgrade.md) always checks it.

The install script checks it when `openssl` is OpenSSL 3 or newer, and refuses a release whose signature is wrong or missing. **The `openssl` that comes with macOS can't check it.** The script then says that the signature was not verified, and relies on the checksum. To install nothing unverified, install OpenSSL (`brew install openssl`) and run:

```sh
LOCALBASE_SIGNATURE=require sh install.sh
```

## Running as a service

`local-base start` installs, enables and starts a service for your user. It needs no root. `stop`, `restart` and `status` manage it, and `logs` reads its logs.

| Platform | Manager | Name |
| --- | --- | --- |
| macOS | launchd | `com.localbase.gateway.<hash>`, a LaunchAgent |
| Linux | systemd `--user` | `local-base-gateway-<hash>.service` |
| Windows | Task Scheduler | A task for your user, at sign-in |

The hash comes from the data directory, so each data directory gets its own service.

On Linux a user service starts when you sign in and stops when you sign out. To start it at boot and keep it running:

```sh
loginctl enable-linger "$USER"
```

If `start` says the user manager isn't running, you probably got to this account with `su` or `sudo`. Sign in to it directly, or turn lingering on for it with `sudo`.

Its output goes to the user journal (`journalctl --user -u 'local-base-gateway-*'`). To run without a service manager, use `local-base serve`.

## Uninstall

**This deletes all LocalBase data, including downloaded models, API keys and custom voices.** To keep the data, run only `local-base stop` and delete the executable.

```sh
local-base uninstall --dry-run                 # what it would remove
local-base uninstall --yes                     # removes the service and the data directory
rm -f ~/.local/bin/local-base ~/.local/bin/local-base.previous
rm -rf ~/.local/share/doc/local-base
```

If you turned lingering on only for LocalBase, turn it off with `loginctl disable-linger`. Backups you made stay where they are, and chat history stays in your browser.

## Signing setup for maintainers

On a version tag, `.github/workflows/release.yml` signs and notarizes the macOS executables and creates a draft release with build attestations. It needs these secrets, which belong in the protected [`release` environment](repo-settings.md#the-release-environment), except the team ID:

| Secret | What it holds |
| --- | --- |
| `APPLE_CERTIFICATE` | Developer ID Application certificate, as a base64-encoded `.p12` |
| `APPLE_CERTIFICATE_PASS` | Password of that `.p12` |
| `APPLE_ID` | Apple ID used for notarization |
| `APPLE_ID_PASSWORD` | App-specific password for that Apple ID |
| `APPLE_TEAM_ID` | Apple developer team ID |

Pull requests build unsigned artifacts and publish nothing. The Ed25519 release key stays with the maintainer, who signs the checksum list by hand. See the [release checklist](release-checklist.md).
