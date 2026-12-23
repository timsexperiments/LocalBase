#!/bin/sh
# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Installs LocalBase from a GitHub release archive after verifying its checksum, and the
# maintainer's signature over the checksums where OpenSSL 3 or newer is installed. It never
# uses sudo and writes only to the install and license directories.
set -eu

# One "<id> <base64 Ed25519 key>" per line: the keys in assets/release-keys.json that aren't revoked.
release_keys='localbase-release-1 fyDKIGw0lyzXh1o3htXDnXxmD1Y92269V6UTDLAwpJ4='

if [ "${1:-}" = --help ] || [ "${1:-}" = -h ]; then
  cat <<'HELP'
Install LocalBase from its GitHub release archive.

LOCALBASE_VERSION      release to install (default: latest)
LOCALBASE_INSTALL_DIR  CLI destination (default: ~/.local/bin)
LOCALBASE_LICENSE_DIR  license destination (default: ~/.local/share/doc/local-base)
LOCALBASE_RELEASE_URL  download from this base URL instead of GitHub: https, a file: URL,
                       or http on this computer
LOCALBASE_SIGNATURE    check (default): verify the release signature if this computer can,
                       and say so if it can't
                       require: install nothing that can't be verified
                       skip: rely on the checksum alone, for a release without a signature

The previous binary, if any, is kept as local-base.previous for rollback.
HELP
  exit 0
fi

die() {
  echo "LocalBase installer: $1" >&2
  exit 1
}

repo=timsexperiments/LocalBase
case "$(uname -s)" in
  Darwin) os=macos ;;
  Linux) os=linux ;;
  *) die "unsupported operating system: $(uname -s)" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

if [ "$os" = macos ]; then unpackers=unzip; else unpackers='tar gzip'; fi
for tool in curl awk $unpackers; do
  command -v "$tool" > /dev/null 2>&1 || die "$tool is missing. Install it with your package manager, then run this again."
done

signature_policy=${LOCALBASE_SIGNATURE:-check}
case "$signature_policy" in
  check | require | skip) ;;
  *) die "LOCALBASE_SIGNATURE must be check, require or skip" ;;
esac

version=${LOCALBASE_VERSION:-latest}
if [ -n "${LOCALBASE_RELEASE_URL:-}" ]; then
  release_url=$LOCALBASE_RELEASE_URL
elif [ "$version" = latest ]; then
  release_url="https://github.com/$repo/releases/latest/download"
else
  case "$version" in v*) tag=$version ;; *) tag="v$version" ;; esac
  release_url="https://github.com/$repo/releases/download/$tag"
fi
case "$release_url" in
  https://*) protocol='=https' ;;
  file://*) protocol='=file' ;;
  http://127.0.0.1[:/]* | http://localhost[:/]*) protocol='=http' ;;
  *) die "LOCALBASE_RELEASE_URL must be an https:// or file:// address, or an http:// one on this computer" ;;
esac

name="local-base-$os-$arch"
if [ "$os" = macos ]; then archive="$name.zip"; else archive="$name.tar.gz"; fi
install_dir=${LOCALBASE_INSTALL_DIR:-"$HOME/.local/bin"}
# Outside the data directory: LocalBase refuses to initialize a nonempty one.
license_dir=${LOCALBASE_LICENSE_DIR:-"$HOME/.local/share/doc/local-base"}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/local-base-install.XXXXXX")
trap 'rm -rf "$tmp" "$install_dir/.local-base.new" "$install_dir/.local-base.previous.new"' 0 HUP INT TERM

download() {
  curl --proto "$protocol" --proto-redir '=https' --tlsv1.2 -fsSL "$release_url/$1" -o "$tmp/$1"
}

write_public_key() {
  ed25519_der_prefix=MCowBQYDK2VwAyEA
  printf -- '-----BEGIN PUBLIC KEY-----\n%s%s\n-----END PUBLIC KEY-----\n' "$ed25519_der_prefix" "$1" > "$tmp/key.pem"
}

can_verify_signatures() {
  write_public_key "${release_keys##* }"
  openssl pkey -pubin -in "$tmp/key.pem" -noout > /dev/null 2>&1 || return 1
  case "$(openssl pkeyutl -help 2>&1)" in *-rawin*) ;; *) return 1 ;; esac
}

print_signer() {
  while read -r id signature; do
    key=$(printf '%s\n' "$release_keys" | awk -v id="$id" '$1 == id { print $2 }')
    [ -n "$key" ] || continue
    write_public_key "$key"
    printf '%s' "$signature" | openssl base64 -d -A > "$tmp/signature" 2> /dev/null || continue
    if openssl pkeyutl -verify -pubin -inkey "$tmp/key.pem" -rawin -in "$tmp/checksums.txt" \
      -sigfile "$tmp/signature" > /dev/null 2>&1; then
      printf '%s' "$id"
      return 0
    fi
  done < "$tmp/checksums.txt.sig"
  return 1
}

warn_unverified() {
  echo "LocalBase installer: the release signature was NOT verified: $1. Only the checksum is checked, and it comes from the same place as the archive." >&2
}

download checksums.txt || die "could not download $release_url/checksums.txt. Check your connection, then run this again."
if [ "$signature_policy" = skip ]; then
  warn_unverified "LOCALBASE_SIGNATURE is skip"
elif can_verify_signatures; then
  download checksums.txt.sig || die "could not download checksums.txt.sig, the release signature, so nothing was installed. Releases before 0.2.0 have none: to install one, set LOCALBASE_SIGNATURE=skip."
  signer=$(print_signer) || die "checksums.txt is not signed by a LocalBase release key, so nothing was installed."
  printf 'Verified the release signature by %s\n' "$signer"
elif [ "$signature_policy" = require ]; then
  die "cannot verify the release signature, so nothing was installed: that needs OpenSSL 3 or newer."
else
  warn_unverified "that needs OpenSSL 3 or newer, which isn't on your PATH"
fi

download "$archive" || die "could not download $release_url/$archive. Check your connection and the space in ${TMPDIR:-/tmp}, then run this again."
awk -v name="$archive" '$2 == name { print $1 "  " $2 }' "$tmp/checksums.txt" > "$tmp/archive.sha256"
[ -s "$tmp/archive.sha256" ] || die "checksum entry missing for $archive"
if command -v shasum > /dev/null 2>&1; then
  (cd "$tmp" && shasum -a 256 -c archive.sha256 > /dev/null) || die "checksum mismatch for $archive"
elif command -v sha256sum > /dev/null 2>&1; then
  (cd "$tmp" && sha256sum -c archive.sha256 > /dev/null) || die "checksum mismatch for $archive"
else
  die "sha256sum is missing. Install it with your package manager, then run this again."
fi

mkdir "$tmp/unpacked"
if [ "$os" = macos ]; then
  unzip -q "$tmp/$archive" -d "$tmp/unpacked"
else
  tar -xzf "$tmp/$archive" -C "$tmp/unpacked"
fi
chmod 755 "$tmp/unpacked/$name"
new_version=$("$tmp/unpacked/$name" --version) || die "the downloaded binary does not run on this machine"
if [ "$version" != latest ] && [ "$new_version" != "${version#v}" ]; then
  die "asked for LocalBase ${version#v} but was sent $new_version, so nothing was installed."
fi

mkdir -p "$install_dir" "$license_dir" || die "could not make $install_dir and $license_dir. Choose others with LOCALBASE_INSTALL_DIR and LOCALBASE_LICENSE_DIR."
# Replace by rename within one directory. Copying over a binary in place can
# make macOS kill it, because the kernel caches code signatures per inode.
cp "$tmp/unpacked/$name" "$install_dir/.local-base.new" || die "could not write to $install_dir. Check its permissions and free space, or choose another with LOCALBASE_INSTALL_DIR."
if [ -e "$install_dir/local-base" ]; then
  cp -p "$install_dir/local-base" "$install_dir/.local-base.previous.new"
  mv -f "$install_dir/.local-base.previous.new" "$install_dir/local-base.previous"
  upgraded=1
else
  upgraded=0
fi
mv -f "$install_dir/.local-base.new" "$install_dir/local-base"
cp "$tmp/unpacked/LICENSE" "$tmp/unpacked/THIRD_PARTY_NOTICES.txt" "$license_dir/"

printf 'Installed LocalBase %s to %s/local-base\n' "$new_version" "$install_dir"
case ":${PATH:-}:" in
  *":$install_dir:"*) ;;
  *) printf 'Add %s to your PATH.\n' "$install_dir" ;;
esac
if [ "$upgraded" = 1 ]; then
  printf 'Previous binary kept as %s/local-base.previous. If the service is running, apply the upgrade with: local-base restart\n' "$install_dir"
else
  printf 'Next, start the gateway as a user service with: local-base start\n'
fi
