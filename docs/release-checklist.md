# Release checklist

For maintainers. The release stays a draft until someone has reviewed the actual files and signed them. Record the commit, workflow run, test results, known limits and approval with the release. Results from another commit don't count.

## Before tagging

- [ ] The commit is on `main`, the checkout is clean, and the `checks` job and the repository guards pass. Review skipped tests.
- [ ] `package.json` has the version, and [the changelog](../CHANGELOG.md) has its release date. Read the notes with `scripts/release/build.sh notes`.
- [ ] `LICENSE` and third-party notices are current. The history and archives hold no secrets or private material.
- [ ] [Repository settings](repo-settings.md), protected tags and [Apple signing secrets](install.md#signing-setup-for-maintainers) are in place, the secrets in the protected [`release` environment](repo-settings.md#the-release-environment) and not in the repository. Only trusted maintainers can publish or change signing workflows.
- [ ] The private key matches [the public key in the build](../assets/release-keys.json) and is backed up, as below.
- [ ] From a clean checkout, `make bootstrap` and `make rehearse` pass. On a Mac with Homebrew, so does `scripts/release/rehearse.sh /tmp/release` followed by `bun scripts/release/rehearse-homebrew.ts /tmp/release/dist`.
- [ ] For 0.2.0, the advisory for the [known issue in 0.1.0](../SECURITY.md#known-issue-in-010) is ready to publish.

### Product checks

Use disposable data directories.

- [ ] Install, sign in from the printed link, chat, stream, cancel, restart and uninstall. Test the macOS and Linux services and Windows Task Scheduler, and the Windows ZIP on a fresh computer.
- [ ] For 0.2.0, point the build at a copy of a 0.1.0 data directory. It must refuse it and leave it unchanged.
- [ ] On a Mac, `make rehearse` passes its upgrade and restore steps. CI runs it on Linux, without the service. A real signed upgrade needs two compatible releases, so record it as pending until then.
- [ ] On a Mac, `bun test/platform/models-check.ts --video` passes, and the image, video and speech it leaves look and sound right.
- [ ] Try a computer with 8 or 16 GB of memory.
- [ ] On a real phone: sign-in, a stream in the background, sharing, a screen reader and microphone recording.
- [ ] Run video and GPU placement on real NVIDIA hardware before claiming support.
- [ ] For anything untested, hold the release or limit the claim in the README and notes.

### Signing key

The Ed25519 private key is in the maintainer's login Keychain, service `com.timsexperiments.localbase.releases`, account `localbase-release-1`. It is separate from the Apple credentials.

- [ ] Keep an encrypted offline backup in a second place, and its passphrase somewhere else. Restore it once and check that it gives the pinned public key. Never put private material in release files, CI secrets, logs, chat or a tracked file.
- [ ] If the key is missing, doesn't match or may be compromised, stop. Installed copies can't learn that a key was revoked, so plan a rotation, or publish manual instructions.

## Create the draft

Push a signed or annotated `v*` tag for the reviewed commit. That starts [the release workflow](../.github/workflows/release.yml), which creates a **draft**. Check that it ran on that commit, every job passed, and Apple accepted both macOS archives.

## Review the draft

Run these from the reviewed checkout, in one shell. Stop at any failure.

```sh
repo=timsexperiments/LocalBase
tag=v0.2.0
commit="$(git rev-parse "$tag^{commit}")"
test "$commit" = "$(git rev-parse HEAD)"
test -z "$(git status --porcelain)"
test "$(gh release view "$tag" --repo "$repo" --json isDraft -q .isDraft)" = true
draft="$(mktemp -d)"
gh release download "$tag" --repo "$repo" --dir "$draft"
gh attestation verify "$draft/checksums.txt" --repo "$repo" \
  --signer-workflow "$repo/.github/workflows/release.yml" --source-digest "$commit"
(cd "$draft" && shasum -a 256 -c checksums.txt)
```

- [ ] The draft holds exactly these 10 files:

  | File | Count |
  | --- | --- |
  | `local-base-macos-{arm64,x64}.zip` | 2 |
  | `local-base-linux-{arm64,x64}.tar.gz` | 2 |
  | `local-base-windows-x64.zip` | 1 |
  | `local-base-source.tar.gz` | 1 |
  | `local-base.spdx.json` | 1 |
  | `install.sh`, `local-base.rb`, `checksums.txt` | 3 |

- [ ] Run the same `gh attestation verify` on each archive. Check that the source archive matches the tag, and read the installer and formula.
- [ ] On a clean Mac, download each macOS archive in a browser and extract it. Set `binary` to the extracted file's path and run:

```sh
codesign --verify --strict --verbose=2 "$binary"
spctl --assess -vv --type open --context context:primary-signature "$binary"
"$binary" --json --version
```

## Sign

This hashes every listed file, signs the checksum list and verifies the result against the pinned public key. It won't replace an existing signature.

```sh
bun --no-env-file scripts/sign-checksums.ts "$draft" localbase-release-1 --keychain
```

To use a key file instead, set `LOCALBASE_RELEASE_PRIVATE_KEY_FILE` to its path and leave out `--keychain`.

Upload only the signature, then download everything again and compare:

```sh
test "$(gh release view "$tag" --repo "$repo" --json isDraft -q .isDraft)" = true &&
  gh release upload "$tag" "$draft/checksums.txt.sig" --repo "$repo"
review="$(mktemp -d)"
gh release download "$tag" --repo "$repo" --dir "$review"
diff -qr "$draft" "$review"
(cd "$review" && shasum -a 256 -c checksums.txt)
```

- [ ] If a file changed, stop, find out why, and review and sign again.

## Publish

- [ ] Publish the draft as the latest release. `gh api repos/timsexperiments/LocalBase/releases/latest -q .tag_name` must print the tag. Check it again after any runtime release, because the installer uses it. Runtimes are [released on their own](internals/native-runtimes.md#release-a-runtime).
- [ ] Download from the public addresses, verify again, and try the installer and the Windows ZIP on clean accounts.
- [ ] Update the README's release status and publish any agreed advisory.
- [ ] Update [the Homebrew tap](#homebrew-tap).

## Homebrew tap

The release holds `local-base.rb`, whose addresses work only once the release is public. The rest of the tap's files are in [`packaging/homebrew/tap`](../packaging/homebrew/tap/). To create the tap, once, from this checkout at the released tag:

```sh
gh repo create timsexperiments/homebrew-tap --public --description "Homebrew formula for LocalBase"
git clone https://github.com/timsexperiments/homebrew-tap.git ../homebrew-tap
cp -R packaging/homebrew/tap/. ../homebrew-tap/
cp LICENSE ../homebrew-tap/
git -C ../homebrew-tap config user.name "$(git config user.name)"
git -C ../homebrew-tap config user.email "$(git config user.email)"
```

The last two lines keep this checkout's public name and address on the tap's commits. Check that they are the ones you want to publish.

For every release, `$review` being the files you downloaded and verified above:

```sh
mkdir -p ../homebrew-tap/Formula
cp "$review/local-base.rb" ../homebrew-tap/Formula/
git -C ../homebrew-tap add .
git -C ../homebrew-tap commit -m "local-base ${tag#v}"
git -C ../homebrew-tap push
```

- [ ] The tap's **Test** workflow passes on macOS and Linux.
- [ ] `brew install timsexperiments/tap/local-base` works on a Mac that doesn't have it.
- [ ] The first time, replace "There is no Homebrew tap yet" in [install](install.md#install-by-hand) with that command.
