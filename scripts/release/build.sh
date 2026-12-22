#!/usr/bin/env bash
# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Builds the release files into OUTPUT/dist. Used by .github/workflows/release.yml and
# rehearse.sh. It needs a clean checkout, the pinned Bun, syft and jq.
#
#   scripts/release/build.sh archives OUTPUT   binary archives, source archive and SBOM
#   scripts/release/build.sh finish   OUTPUT   add the installer, Homebrew formula and checksums
#   scripts/release/build.sh notes             print the release notes
#   scripts/release/build.sh version           print the version in the source
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"

source_version() {
  jq -er .version "$repo/effect/package.json"
}

sha256() {
  if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

# A build that trusts a test signing key has LOCALBASE_TEST_KEY replaced by that key.
refuse_test_key() {
  local archive binary
  for archive in "$1"/local-base-{macos,windows}-*.zip "$1"/local-base-linux-*.tar.gz; do
    binary="$(mktemp "${TMPDIR:-/tmp}/lb-binary.XXXXXX")"
    case "$archive" in
      *windows*) unzip -p "$archive" local-base.exe > "$binary" ;;
      *.zip) unzip -p "$archive" "$(basename "$archive" .zip)" > "$binary" ;;
      *) tar -xzOf "$archive" "$(basename "$archive" .tar.gz)" > "$binary" ;;
    esac
    LC_ALL=C grep -aq LOCALBASE_TEST_KEY "$binary" || { echo "$archive was built with a test signing key" >&2; exit 1; }
    rm -f "$binary"
  done
}

sbom() {
  local metadata=$1 file=$2
  syft scan "dir:$metadata" --override-default-catalogers javascript-package-cataloger \
    --source-name local-base --source-version "$(source_version)" -o "spdx-json=$file.tmp"
  # Syft cannot infer the project's own license or version from the metadata directory.
  jq --arg version "$(source_version)" '
    (.packages[] | select(.name == "local-base")) |= (.licenseDeclared = "AGPL-3.0-or-later" | .versionInfo = $version)
  ' "$file.tmp" > "$file"
  rm "$file.tmp"
  jq -e '(["local-base", "bun", "effect", "@effect/platform-bun", "@effect/platform-node-shared", "@effect/sql-sqlite-bun", "ws"]
    - [.packages[].name]) == []' "$file" > /dev/null
}

archives() {
  local dist=$1 built
  cd "$repo/effect"
  bun install --frozen-lockfile
  built="$(bun run package | tail -1)"
  (cd "$built" && sha256 -c checksums.txt)
  refuse_test_key "$built"
  cp "$built"/local-base-* "$dist/"
  sbom "$(dirname "$built")/metadata" "$dist/local-base.spdx.json"
}

checksums() {
  local sums
  rm -f "$1/checksums.txt"
  sums="$(cd "$1" && sha256 -- *)"
  printf '%s\n' "$sums" > "$1/checksums.txt"
}

finish() {
  local dist=$1
  cp "$repo/scripts/install.sh" "$dist/install.sh"
  checksums "$dist"
  "$repo/scripts/release/render-formula.sh" "$(source_version)" "$dist/checksums.txt" > "$dist/local-base.rb"
  checksums "$dist"
}

notes() {
  local blob section
  blob="https://github.com/${GITHUB_REPOSITORY:-timsexperiments/LocalBase}/blob/${GITHUB_SHA:-$(git -C "$repo" rev-parse HEAD)}"
  section="$(awk -v version="$(source_version)" '
    index($0, "## [" version "]") == 1 { found = 1; next }
    found && /^## \[/ { exit }
    found { print }
  ' "$repo/CHANGELOG.md")"
  [ -n "$section" ] || { echo "CHANGELOG.md has no notes for this version" >&2; exit 1; }
  {
    printf '%s\n' "$section"
    printf '\n## Windows\n\nThe Windows executable has no Authenticode signature. See the [setup instructions](docs/install.md).\n'
  } | sed -E "s@\]\(([A-Za-z0-9._-]+(/|\.md))@]($blob/\1@g"
}

command=${1:-}
case "$command" in
  version) source_version ;;
  notes) notes ;;
  archives | finish)
    [ $# -eq 2 ] || { echo "usage: build.sh $command OUTPUT" >&2; exit 2; }
    mkdir -p "$2/dist"
    "$command" "$(cd "$2/dist" && pwd)"
    ;;
  *)
    echo "usage: build.sh archives|finish OUTPUT, or build.sh notes|version" >&2
    exit 2
    ;;
esac
