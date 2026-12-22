# Distributions with systemd as PID 1 and an ordinary user, for linux-check.ts.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS ubuntu
ENV DEBIAN_FRONTEND=noninteractive container=docker
RUN apt-get update \
 && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd curl ca-certificates busybox-static \
 && rm -rf /var/lib/apt/lists/* \
 && userdel -r ubuntu \
 && useradd --create-home --uid 1000 --shell /bin/bash lb
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS debian
ENV DEBIAN_FRONTEND=noninteractive container=docker
RUN apt-get update \
 && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd curl ca-certificates busybox-static \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 --shell /bin/bash lb
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]

FROM fedora:43@sha256:f01112b9a1f1d0504ad962d9adfa401425033f8ab067e0a821904ebdde5b8ca5 AS fedora
ENV container=docker
RUN dnf install -y --setopt=install_weak_deps=False systemd dbus-broker systemd-pam curl ca-certificates busybox \
 && dnf clean all \
 && useradd --create-home --uid 1000 --shell /bin/bash lb
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
