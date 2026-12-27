#!/usr/bin/env bash
# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Runs the release workflow's local steps and checks what they made. Publishes nothing.
#   scripts/release/rehearse.sh [OUTPUT] [PORT]      needs `make bootstrap` and a clean checkout
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$repo/.cache/tools/bin:$PATH"
output=${1:-}
port=${2:-26010}
work="$(mktemp -d "${TMPDIR:-/tmp}/lb-rehearsal.XXXXXX")"
trap 'rm -rf "$work"' EXIT
[ -n "$output" ] || output=$work/output
mkdir -p "$output"
output="$(cd "$output" && pwd)"
dist=$output/dist
step() { printf '\n== %s\n' "$1"; }
fail() { printf 'REHEARSAL FAILED: %s\n' "$1" >&2; exit 1; }
warnings=0
warn() { printf 'warning: %s\n' "$1"; warnings=$((warnings + 1)); }
cd "$repo"
command -v syft > /dev/null || fail "syft is missing; run make bootstrap"

step "version and changelog, as the tag would check them"
version="$(scripts/release/build.sh version)"
printf 'source version %s, so the tag would be v%s\n' "$version" "$version"
heading="$(grep -m1 -F "## [$version]" CHANGELOG.md || true)"
[ -n "$heading" ] || fail "CHANGELOG.md has no entry for $version"
[[ "$heading" =~ \ -\ [0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || warn "the changelog entry has no date yet: $heading"
if git rev-parse -q --verify "refs/tags/v$version" > /dev/null; then warn "tag v$version already exists locally"; fi

step "archives, source and SBOM"
scripts/release/build.sh archives "$output"

step "archive contents and architectures"
check_archive() { # archive, binary, what file(1) calls its architecture
  local archive=$dist/$1 binary=$2 into=$work/$1 want description
  mkdir "$into"
  case "$archive" in
    *.zip) unzip -q "$archive" -d "$into" ;;
    *) tar -xzf "$archive" -C "$into" ;;
  esac
  want="$(printf '%s\n' LICENSE README.md THIRD_PARTY_NOTICES.txt "$binary" | LC_ALL=C sort)"
  [ "$(cd "$into" && find . -type f | sed 's#^\./##' | LC_ALL=C sort)" = "$want" ] || fail "$1 doesn't hold exactly: $want"
  description="$(file -b "$into/$binary")"
  [[ "$description" == *"$3"* ]] || fail "$binary in $1 has the wrong architecture: $description"
  printf '%s: %s\n' "$1" "$description"
}
check_archive local-base-macos-arm64.zip local-base-macos-arm64 arm64
check_archive local-base-macos-x64.zip local-base-macos-x64 x86_64
check_archive local-base-linux-arm64.tar.gz local-base-linux-arm64 aarch64
check_archive local-base-linux-x64.tar.gz local-base-linux-x64 x86-64
check_archive local-base-windows-x64.zip local-base.exe x86-64
tar -tzf "$dist/local-base-source.tar.gz" > "$work/source.txt"
grep -Fxq LocalBase/src/main.ts "$work/source.txt" || fail "the source archive has no src/main.ts"

step "installer, checksums and Homebrew formula"
scripts/release/build.sh finish "$output"
if command -v ruby > /dev/null; then
  ruby -c "$dist/local-base.rb"
else
  warn "no ruby here, so the formula's syntax wasn't checked"
fi
if grep -q '@' "$dist/local-base.rb"; then fail "the formula has an unfilled placeholder"; fi
(
  cd "$dist"
  if command -v sha256sum > /dev/null; then sha256sum -c checksums.txt; else shasum -a 256 -c checksums.txt; fi
)

step "release notes"
scripts/release/build.sh notes > "$work/notes.md"
printf '%s lines\n' "$(wc -l < "$work/notes.md" | tr -d ' ')"

step "installer test on this machine's archive, with its stamped version and commit"
LOCALBASE_EXPECT_COMMIT="$(git rev-parse HEAD)" LOCALBASE_EXPECT_VERSION=$version \
  scripts/release/test-installer.sh "$dist" "$port"

step "upgrade, rollback, backup and restore, with builds that trust a test key"
bun scripts/release/rehearse-upgrade.ts "$((port + 10))"

cat << 'NOTE'

== passed. Only a real tag run can prove:

- macOS signing, notarization and the Gatekeeper assessment
- provenance and SBOM attestations
- creating the draft release, with the workflow's permissions and secrets
- the installer downloading from the real release URLs
NOTE
printf '\nWarnings: %s\n' "$warnings"
