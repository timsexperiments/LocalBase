# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS shader-tools
RUN apt-get update && apt-get install -y --no-install-recommends glslc libvulkan-dev spirv-headers
RUN mkdir -p /opt/glslc/lib \
  && cp /usr/bin/glslc /opt/glslc/ \
  && cp -L $(ldd /usr/bin/glslc | grep -o '/[^ ]*') /opt/glslc/lib/ \
  && printf '#!/bin/sh\nexec %s --library-path /opt/glslc/lib /opt/glslc/glslc "$@"\n' \
    "$(ls /opt/glslc/lib/ld-linux-*)" > /opt/glslc/run \
  && chmod +x /opt/glslc/run

# Ubuntu 22.04 sets the oldest glibc the runtimes start on. Its own glslc and Vulkan headers are too old for ggml.
FROM ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
  binutils build-essential ca-certificates cmake git libgomp1 libvulkan-dev
COPY --from=shader-tools /opt/glslc /opt/glslc
COPY --from=shader-tools /usr/include/vulkan /usr/local/include/vulkan
COPY --from=shader-tools /usr/include/vk_video /usr/local/include/vk_video
COPY --from=shader-tools /usr/include/spirv /usr/local/include/spirv
COPY --from=shader-tools /usr/share/cmake/SPIRV-Headers /usr/local/share/cmake/SPIRV-Headers
RUN ln -s /opt/glslc/run /usr/local/bin/glslc

FROM ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f AS ubuntu
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libgomp1 libstdc++6

FROM debian:12-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS debian
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libgomp1 libstdc++6

# Mesa includes a Vulkan driver that runs on the CPU. The one in Debian 12 crashes on ggml's shaders.
FROM ubuntu AS ubuntu-vulkan
RUN apt-get install -y --no-install-recommends libvulkan1 mesa-vulkan-drivers

FROM debian AS debian-vulkan
RUN apt-get install -y --no-install-recommends libvulkan1
