// The oldest Linux the published runtimes start on, which is the one the managed llama.cpp needs.
import { $ } from "bun"

export const LINUX_FLOOR = { GLIBC: "2.34", GLIBCXX: "3.4.30", CXXABI: "1.3.13" } as const

export const linuxRequirements = {
  buildBaseline: "Ubuntu 22.04 x86_64",
  gpu: "Vulkan loader and a compatible Vulkan GPU driver",
  systemLibraries: `glibc ${LINUX_FLOOR.GLIBC} and GLIBCXX_${LINUX_FLOOR.GLIBCXX} (GCC 12), or newer`
} as const

const newerThan = (version: string, floor: string) => Bun.semver.order(pad(version), pad(floor)) > 0
const pad = (version: string) => [...version.split("."), "0", "0"].slice(0, 3).join(".")

/** What `readelf --version-info --dynamic` shows a program needs beyond the floor and the libraries given. */
export const beyondFloor = (readelf: string, libraries: ReadonlyArray<string>): string[] => {
  const versions = [...readelf.matchAll(/Name: ((GLIBC|GLIBCXX|CXXABI)_([\d.]+))/g)]
    .filter(([, , family, version]) => newerThan(version!, LINUX_FLOOR[family as keyof typeof LINUX_FLOOR]))
    .map(([, name]) => name!)
  const needed = [...readelf.matchAll(/\(NEEDED\).*\[(.+)\]/g)].map(([, name]) => name!)
  if (needed.length === 0) throw new Error("readelf listed no libraries.")
  return [...new Set([...versions, ...needed.filter((name) => !libraries.includes(name))])]
}

const SYSTEM_LIBRARIES = [
  "libc.so.6",
  "libm.so.6",
  "libgcc_s.so.1",
  "libstdc++.so.6",
  "ld-linux-x86-64.so.2",
  "ld-linux-aarch64.so.1"
]

export const assertLinuxFloor = async (binary: string, libraries: ReadonlyArray<string>) => {
  const beyond = beyondFloor(await $`readelf --version-info --dynamic --wide ${binary}`.text(), [
    ...SYSTEM_LIBRARIES,
    ...libraries
  ])
  if (beyond.length > 0) throw new Error(`${binary} needs more than the oldest supported Linux: ${beyond.join(", ")}.`)
}
