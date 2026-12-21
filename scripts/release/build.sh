#!/usr/bin/env bash
# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Builds and packages Go and Effect release archives. Used by .github/workflows/release.yml
# and runnable locally. Effect also stages its build under effect/dist/.
#
#   scripts/release/build.sh binaries  OUTPUT   cross-compile every target
#   scripts/release/build.sh effect    OUTPUT   build Effect archives and SBOM into OUTPUT/effect
#   scripts/release/build.sh sbom      OUTPUT   inventory all four Go binaries
#   scripts/release/build.sh package   OUTPUT   archive OUTPUT/bin into OUTPUT/dist
#   scripts/release/build.sh checksums OUTPUT   write OUTPUT/dist/checksums.txt
#   scripts/release/build.sh version            print the version in the source
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
# Archive names match v0.1.0, so older copies of the installer keep working.
targets="macos-arm64:darwin:arm64 macos-x64:darwin:amd64 linux-x64:linux:amd64 linux-arm64:linux:arm64"
# scripts/build.sh is the one build recipe; this only chooses the targets.
build="$repo/scripts/build.sh"

source_version() {
  "$build" --version
}

binaries() {
  local output=$1 version entry name goos goarch
  version="${LOCALBASE_VERSION:-$(source_version)}"
  [ -n "$version" ] || { echo "build: cannot read the version from the source" >&2; exit 1; }
  mkdir -p "$output/bin"
  for entry in $targets; do
    IFS=: read -r name goos goarch <<< "$entry"
    GOOS=$goos GOARCH=$goarch VERSION=$version "$build" "$output/bin/local-base-$name" > /dev/null
    printf 'built %s\n' "local-base-$name"
  done
}

# Syft cannot infer project licensing from binaries or the JS metadata directory.
project_metadata() {
  local file=$1
  jq --arg version "$(source_version)" '
    (.packages[] | select(.name == "local-base" or .name == "local-base-effect" or
      .name == "github.com/timsexperiments/LocalBase")) |=
      (.licenseDeclared = "AGPL-3.0-or-later" | .versionInfo = $version)
  ' "$file" > "$file.tmp"
  mv "$file.tmp" "$file"
}

sbom() {
  local output=$1 file="$1/dist/local-base.spdx.json" entry
  for entry in $targets; do
    test -s "$output/bin/local-base-${entry%%:*}" || { echo "Missing binary for $entry" >&2; exit 1; }
  done
  # macOS links dependencies absent from the Linux executable.
  syft scan "dir:$output/bin" --override-default-catalogers go-module-binary-cataloger \
    --source-name local-base --source-version "$(source_version)" -o "spdx-json=$file"
  project_metadata "$file"
  jq -e '(["modernc.org/sqlite", "github.com/mattn/go-isatty", "github.com/ncruces/go-strftime"] - [.packages[].name]) == []' "$file" >/dev/null
}

effect() {
  local output=$1 archives metadata
  cd "$repo/effect"
  bun install --frozen-lockfile
  archives="$(bun run package | tail -1)"
  metadata="$(dirname "$archives")/metadata"
  mkdir -p "$output/effect"
  (
    cd "$archives"
    if command -v sha256sum >/dev/null; then sha256sum -c checksums.txt; else shasum -a 256 -c checksums.txt; fi
    for arch in arm64 x64; do
      cp "local-base-effect-macos-$arch.zip" "local-base-effect-linux-$arch.tar.gz" "$output/effect/"
    done
    cp local-base-windows-x64.zip local-base-effect-source.tar.gz "$output/effect/"
  )
  syft scan "dir:$metadata" --override-default-catalogers javascript-package-cataloger \
    --source-name local-base-effect --source-version "$(source_version)" \
    -o "spdx-json=$output/effect/local-base-effect.spdx.json"
  project_metadata "$output/effect/local-base-effect.spdx.json"
  jq -e '(["bun", "effect", "@effect/platform-bun", "@effect/platform-node-shared", "@effect/sql-sqlite-bun", "ws"] - [.packages[].name]) == []' \
    "$output/effect/local-base-effect.spdx.json" >/dev/null
}

package() {
  local output=$1 entry name goos goarch staging archive
  mkdir -p "$output/dist"
  for entry in $targets; do
    IFS=: read -r name goos goarch <<< "$entry"
    staging="$(mktemp -d "${TMPDIR:-/tmp}/lb-package.XXXXXX")"
    cp "$output/bin/local-base-$name" "$staging/"
    chmod 755 "$staging/local-base-$name"
    cp "$repo/LICENSE" "$repo/README.md" "$staging/"
    cp "$repo/THIRD_PARTY_NOTICES.md" "$staging/THIRD_PARTY_NOTICES.txt"
    if [ "$goos" = darwin ]; then
      # Notarization accepts zip, not tar.gz.
      archive="$output/dist/local-base-$name.zip"
      rm -f "$archive"
      (cd "$staging" && zip -qX "$archive" ./*)
    else
      archive="$output/dist/local-base-$name.tar.gz"
      (cd "$staging" && COPYFILE_DISABLE=1 tar -czf "$archive" ./*)
    fi
    rm -rf "$staging"
    printf 'packaged %s\n' "$(basename "$archive")"
  done
}

checksums() {
  local dist=$1/dist
  (
    cd "$dist"
    rm -f checksums.txt
    if command -v sha256sum > /dev/null 2>&1; then
      sha256sum ./* | sed 's# \*\{0,1\}\./# #; s#  *# #; s# #  #' > "$TMPDIR_CHECKSUMS"
    else
      shasum -a 256 ./* | sed 's# \*\{0,1\}\./# #; s#  *# #; s# #  #' > "$TMPDIR_CHECKSUMS"
    fi
    mv "$TMPDIR_CHECKSUMS" checksums.txt
  )
}

command=${1:-}
case "$command" in
  version) source_version ;;
  binaries | effect | sbom | package | checksums)
    [ $# -eq 2 ] || { echo "usage: build.sh $command OUTPUT" >&2; exit 2; }
    mkdir -p "$2"
    output="$(cd "$2" && pwd)"
    TMPDIR_CHECKSUMS="$output/.checksums.tmp"
    "$command" "$output"
    ;;
  *)
    echo "usage: build.sh binaries|effect|sbom|package|checksums OUTPUT, or build.sh version" >&2
    exit 2
    ;;
esac
