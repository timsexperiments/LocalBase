#!/bin/bash
# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Runs local-base as a systemd user service in a disposable Debian container, where systemd is PID 1:
# start, a pending change that restart applies, the journal, stop and uninstall. Needs Docker and jq.
#
#   effect/test/platform/systemd-check.sh
set -uo pipefail
effect="$(cd "$(dirname "$0")/../.." && pwd)"
name="localbase-systemd-check-$$"
work=$(mktemp -d "${TMPDIR:-/tmp}/localbase-systemd-check-XXXXXX")
fails=0

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1
  docker rmi -f "$name" >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT

check() {
  local what=$1
  shift
  if "$@"; then echo "ok   $what"; else echo "FAIL $what"; fails=$((fails + 1)); fi
}
need() {
  check "$@"
  [ $fails = 0 ] || exit 1
}
within_60s() {
  for _ in $(seq 1 60); do
    "$@" >/dev/null 2>&1 && return
    sleep 1
  done
  return 1
}
in_container() { docker exec "$name" "$@"; }
as_user() {
  docker exec -u lb -e HOME=/home/lb -e XDG_RUNTIME_DIR=/run/user/1000 -w /home/lb "$name" "$@"
}
root=/home/lb/root
lb() { as_user local-base --root "$root" "$@"; }
is_healthy_on() { in_container curl -sf -m 2 "http://127.0.0.1:$1/health"; }
has_pending_restart() { [ "$(lb --json config show | jq .data.pendingRestart)" = "$1" ]; }

case $(docker info --format '{{.Architecture}}') in
  aarch64 | arm64) target=bun-linux-arm64 ;;
  *) target=bun-linux-x64-baseline ;;
esac
(cd "$effect" && bun build src/main.ts src/gateway/runs/storeWorker.ts --compile --target=$target --outfile="$work/local-base") >/dev/null || exit 1
docker build -q -t "$name" "$effect/test/platform/systemd-check" >/dev/null || exit 1
docker run -d --name "$name" --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock --tmpfs /tmp "$name" >/dev/null || exit 1
docker cp -q "$work/local-base" "$name:/usr/local/bin/local-base" || exit 1

need "systemd is up" within_60s in_container systemctl is-active systemd-logind.service
in_container loginctl enable-linger lb
need "the user's service manager is up" within_60s as_user systemctl --user is-active default.target

need "init" lb init
need "start" lb start
unit=$(as_user sh -c 'ls ~/.config/systemd/user | grep "^local-base-gateway-.*\.service$"')
check "the unit is active" as_user systemctl --user is-active --quiet "$unit"
check "the unit is enabled" as_user systemctl --user is-enabled --quiet "$unit"
port=$(lb config show | sed -n 's/^port = \([0-9]*\)$/\1/p' | head -1)
check "the gateway answers" within_60s is_healthy_on "$port"

next_port=$((port + 1))
lb config show | sed "s/^port = $port$/port = $next_port/" | docker exec -i -u lb "$name" tee /home/lb/next.toml >/dev/null
check "a change can wait for a restart" lb config apply --file /home/lb/next.toml --restart never
check "the change is pending" has_pending_restart true
check "restart" lb restart
check "the gateway answers on its new port" within_60s is_healthy_on "$next_port"
check "nothing is pending" within_60s has_pending_restart false

check "the gateway writes to the journal" sh -c "docker exec -u lb -e XDG_RUNTIME_DIR=/run/user/1000 $name journalctl --user -u $unit --no-pager -o cat | grep -qi gateway"

check "stop" lb stop
check "the unit is not active" test "$(as_user systemctl --user is-active "$unit")" != active
check "the gateway is gone" test -z "$(is_healthy_on "$next_port")"
check "uninstall" lb uninstall --yes
check "the unit is gone" test -z "$(as_user systemctl --user list-unit-files 'local-base-gateway-*' --no-legend)"
check "the root is gone" as_user test ! -e "$root"

[ $fails = 0 ]
