#!/bin/sh
# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Runs a command from the checkout in a stage of the Dockerfile beside this script:
#   run.sh <stage> <command> [argument...]
# LINUX_BUN names the Linux Bun to use, when the one on PATH isn't. DOCKER_RUN_OPTIONS adds options.
set -eu

stage="$1"
shift
here="$(cd "$(dirname "$0")" && pwd)"
checkout="$(cd "$here/../../.." && pwd)"
image="localbase-runtimes-$stage"

docker build --target "$stage" --tag "$image" "$here"
# shellcheck disable=SC2086
exec docker run --rm --init ${DOCKER_RUN_OPTIONS:-} \
  --user "$(id -u):$(id -g)" --env HOME=/tmp \
  --env GITHUB_ACTIONS=true --env GITHUB_WORKSPACE="$checkout" \
  --volume "$checkout:$checkout" --workdir "$checkout" \
  --volume "${LINUX_BUN:-$(command -v bun)}:/usr/local/bin/bun:ro" \
  "$image" "$@"
