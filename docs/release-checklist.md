# LocalBase 0.2.0 release checklist

Keep the release in draft until a maintainer has reviewed the actual artifacts and completed the signing steps. Record the commit, workflow run, test results, limitations and approval with the release. Historical tests on a different commit do not establish readiness.

## Before tagging

- [ ] Confirm the intended commit is on `main`, the checkout is clean, and CI, Go race tests, contract tests, Effect tests, repository guards and strict documentation checks pass on that commit. Review skipped tests and any architecture-specific failures.
- [ ] Check the source version, set the release date in [the changelog](../CHANGELOG.md) and review the generated notes. Update any old references to the retired 0.1.0 TypeScript implementation. Confirm the [license](../LICENSE), third-party notices and corresponding source are included.
- [ ] Resolve disclosure and mitigation for the [legacy browser permissions issue](internals/merge-readiness.md#4-migration-and-rollback). Review the public history, old PR references and author addresses before exposing the repository. Scan the release archives and history for secrets and private material.
- [ ] Review [repository settings](repo-settings.md), protected tags, workflow permissions and [Apple signing secrets](install.md#signing-setup-for-maintainers). Confirm that only trusted maintainers can publish or change signing workflows.
- [ ] Confirm both updaters use [the same public key](../internal/upgrade/release-keys.json). Back up the private key as described below.
- [ ] On a clean checkout with the pinned Bun version, Go and release tools installed, run `make bootstrap` and `make rehearse`. Keep the unsigned rehearsal separate from the release draft. Check both installers, checksums, archive contents, CPU architectures and both SPDX inventories.

### Product checks

- [ ] Test first install, sign-in from the printed link, first real chat, streaming, cancellation, restart and uninstall with disposable roots. Test the macOS and Linux services and Windows Task Scheduler. Check the Windows ZIP on a fresh machine with the documented prerequisites and normal Windows protections.
- [ ] Rehearse update, rejected signature, corrupted archive, rollback and restore on an isolated copy of a representative long-lived root. Verify the existing data and check the handling of saved runs. See [rollback limitations](upgrade.md). A public signed-to-signed upgrade needs two compatible releases. Record it as pending until exercised.
- [ ] Check low-memory behavior on an 8 or 16 GB machine. Confirm the advertised reserve defaults, transcription language behavior and speech marking. Review long speech output and Decisions wording.
- [ ] On a real phone, check remote sign-in, backgrounding a stream, keyboard navigation, sharing, screen reader access and microphone recording in dictation and Transcribe. Exercise video through the UI and GPU placement on actual NVIDIA hardware before claiming support.
- [ ] For any untested path, decide whether to hold the release or clearly limit the claim in the README and release notes. In particular, keep Windows CUDA and video experimental until measured, disclose missing Authenticode signing, and avoid promising a Homebrew tap until one is available and tested.

### Key custody

The Ed25519 private key belongs in the maintainer's login Keychain under service `com.timsexperiments.localbase.releases`, account `localbase-release-1`. The repository contains its public half. This key is independent of the Apple Developer ID and notarization credentials.

- [ ] Keep an encrypted offline backup in a second location with restricted access. Store the recovery credential separately. Verify recovery in an isolated environment by checking that the restored key yields the pinned public key. Record the date and responsible maintainer. Never include private material in release assets, CI secrets, logs, chat or a tracked file.
- [ ] If the key is missing, mismatched or compromised, stop publication. Plan a verified key rotation. When no trusted signing path remains, publish independently verifiable manual recovery instructions. Existing clients cannot learn revocation automatically.

## Create the draft

After approval, push a signed or annotated version tag for the reviewed commit. A `v*` tag starts [the release workflow](../.github/workflows/release.yml). Confirm the run used the expected commit and all platform jobs passed. Check Apple's accepted notarization receipts for both macOS architectures and both implementations. The workflow creates a **draft**. Its checksum list still needs a maintainer signature.

## Review the exact draft

Use an authenticated GitHub CLI on the maintainer's Mac. Run these steps from the reviewed repository root in the same shell. Stop on any failed command.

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

- [ ] Compare the full draft asset list with the manifest. Expect four Go archives, four macOS/Linux Effect archives, the Windows ZIP, matching source, two SPDX inventories, installer, formula and checksum list. Reject missing, extra, duplicated or unexpected files. Review the installer and formula before execution.
- [ ] Verify archive provenance with the same repository, workflow and source digest checks used above. Inspect both SBOM attestations and confirm each names the correct build. Check the source archive corresponds to the tag.
- [ ] Extract the macOS builds into **separate** directories because their executable names match. On a clean Mac, use a browser download with its original quarantine metadata. Verify the expected Developer ID, Gatekeeper decision, version and commit. Test a fresh root. For each extracted executable, set `binary` to its absolute path and run

```sh
codesign --verify --strict --verbose=2 "$binary"
spctl --assess -vv --type open --context context:primary-signature "$binary"
"$binary" --json --version
```

## Sign locally and attach the signature

Keep the draft directory limited to the downloaded release assets. Use the reviewed checkout's signing tool. The tool hashes every listed file, signs the exact checksum list and verifies the result against the pinned public key. It refuses to overwrite an existing signature. Reviewing the completeness and provenance of the asset list remains a maintainer responsibility.

```sh
(cd effect && bun --no-env-file scripts/sign-checksums.ts "$draft" localbase-release-1 --keychain)
```

For a separately secured PEM, set `LOCALBASE_RELEASE_PRIVATE_KEY_FILE` to its private path and omit `--keychain`. Do not put the key itself in the environment. Use the same key ID and public-key check.

- [ ] Confirm the release is still a draft. Upload only the new signature, then download the complete draft again and compare it with the reviewed directory.

```sh
test "$(gh release view "$tag" --repo "$repo" --json isDraft -q .isDraft)" = true &&
  gh release upload "$tag" "$draft/checksums.txt.sig" --repo "$repo"
review="$(mktemp -d)"
gh release download "$tag" --repo "$repo" --dir "$review"
diff -qr "$draft" "$review"
(cd "$review" && shasum -a 256 -c checksums.txt)
```

- [ ] If any file changed, stop. Investigate, rebuild or replace the draft as needed, and repeat review and signing on the final files. Leave the draft unpublished until the downloaded signature and assets match the reviewed copies.

## Publish and verify

- [ ] A maintainer reviews the final draft and publishes it as the latest release in GitHub. Confirm `gh api repos/timsexperiments/LocalBase/releases/latest -q .tag_name` returns the intended tag. Recheck after separate runtime releases.
- [ ] Download from the public GitHub URLs, verify checksums and provenance again, and confirm the website links point to the same tag. Check both installer variants and the Windows ZIP on clean accounts. Test signed updates from a compatible earlier build when available.
- [ ] Update the README release status, publish any agreed security advisory and record support or rollback instructions. Publish the Homebrew formula only after testing it. Track any outstanding platform checks, contributor policy decisions, screenshots and starter issues separately.
