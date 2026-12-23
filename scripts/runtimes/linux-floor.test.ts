import { expect, test } from "bun:test"
import { beyondFloor } from "./lib/linux-floor"

const readelf = (versions: ReadonlyArray<string>, libraries: ReadonlyArray<string>) =>
  [
    ...libraries.map((name) => ` 0x0000000000000001 (NEEDED)             Shared library: [${name}]`),
    ...versions.map((name) => `  0x0010:   Name: ${name}  Flags: none  Version: 9`)
  ].join("\n")

test.each<[string, string[], string[], string[]]>([
  ["the floor itself", ["GLIBC_2.34", "GLIBC_2.2.5", "GLIBCXX_3.4.30", "CXXABI_1.3.13"], ["libc.so.6"], []],
  ["a newer glibc", ["GLIBC_2.4", "GLIBC_2.35", "GLIBC_2.38"], ["libc.so.6"], ["GLIBC_2.35", "GLIBC_2.38"]],
  ["a newer libstdc++", ["GLIBCXX_3.4.31", "CXXABI_1.3.14"], ["libc.so.6"], ["GLIBCXX_3.4.31", "CXXABI_1.3.14"]],
  ["a library nobody promised", ["GLIBC_2.34"], ["libc.so.6", "libvulkan.so.1"], ["libvulkan.so.1"]]
])("a program that needs %s", (_, versions, libraries, beyond) => {
  expect(beyondFloor(readelf(versions, libraries), ["libc.so.6"])).toEqual(beyond)
})

test("readelf output with no libraries is refused, since it proves nothing", () => {
  expect(() => beyondFloor("", [])).toThrow("no libraries")
})
