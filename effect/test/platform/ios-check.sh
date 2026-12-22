#!/bin/sh
# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Checks the web UI in iOS Safari on the iOS Simulator: no zoom when the composer takes focus, the
# composer above the software keyboard, Return adding a line while Send submits, and Apple's
# accessibility audit of the main pages.
#
#   effect/test/platform/ios-check.sh http://127.0.0.1:<port> [simulator-udid]
#
# The gateway must run with --no-auth over the fake backends (test/support/fakebackend.ts). The device
# is the first booted iPhone unless one is named. LOCALBASE_IOS_CHECK_OUT is where results go.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
base=${1:?usage: ios-check.sh <base-url> [udid]}
udid=${2:-$(xcrun simctl list devices booted | sed -n 's/.*iPhone.*(\([0-9A-F-]\{36\}\)) (Booted).*/\1/p' | head -1)}
[ -n "$udid" ] || { echo "ios-check.sh: boot an iPhone simulator first (xcrun simctl boot <udid>)" >&2; exit 1; }
out=${LOCALBASE_IOS_CHECK_OUT:-${TMPDIR:-/tmp}/localbase-ios-check}
rm -rf "$out/result.xcresult" "$out/attachments"; mkdir -p "$out"
rc=0
TEST_RUNNER_LB_BASE_URL="$base" xcodebuild test -project "$here/ios-check/LBCheck.xcodeproj" -scheme LBSafariUITests \
  -destination "id=$udid" -derivedDataPath "$out/derived" -resultBundlePath "$out/result.xcresult" \
  -only-testing:LBSafariUITests/LBSafariUITests CODE_SIGNING_ALLOWED=NO > "$out/xcodebuild.log" 2>&1 || rc=$?
grep -E "Test Case .*(passed|failed)|error:" "$out/xcodebuild.log" || true
xcrun xcresulttool export attachments --path "$out/result.xcresult" --output-path "$out/attachments" >/dev/null
jq -r '.[].attachments[] | "\(.suggestedHumanReadableName) \(.exportedFileName)"' "$out/attachments/manifest.json" |
  while read -r name file; do
    case $file in *.txt) echo "== ${name%%_0_*}"; cat "$out/attachments/$file"; echo ;; esac
  done
echo "screenshots and reports: $out/attachments"
exit $rc
