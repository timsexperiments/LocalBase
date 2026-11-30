# A disposable Debian with systemd as PID 1, for test/platform/systemd-check.sh.
# The base is pinned by digest (debian:bookworm-slim index, 2026-10-21).
FROM debian@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2
ENV DEBIAN_FRONTEND=noninteractive container=docker
RUN apt-get update \
 && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 --shell /bin/bash lb
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
