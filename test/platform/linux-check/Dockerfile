# Distributions with systemd as PID 1 and an ordinary user, for linux-check.ts.
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS ubuntu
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

FROM fedora:45@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c AS fedora
ENV container=docker
RUN dnf install -y --setopt=install_weak_deps=False systemd dbus-broker systemd-pam curl ca-certificates busybox \
 && dnf clean all \
 && useradd --create-home --uid 1000 --shell /bin/bash lb
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
