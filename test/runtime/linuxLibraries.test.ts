// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { loaderRefusal } from "../../src/runtime/linuxLibraries.ts"

test.each([
  [
    "error while loading shared libraries: libgomp.so.1: cannot open shared object file: No such file or directory",
    ["no libgomp.so.1", "apt install libgomp1", "dnf install libgomp"]
  ],
  [
    "error while loading shared libraries: libother.so.2: cannot open shared object file: No such file or directory",
    ["no libother.so.2", "Install the package that provides it"]
  ],
  ["/lib/libc.so.6: version `GLIBC_2.38' not found (required by whisper-server)", ["newer glibc (GLIBC_2.38)"]],
  [
    "/lib/libstdc++.so.6: version `GLIBCXX_3.4.32' not found (required by whisper-server)",
    ["newer libstdc++ (GLIBCXX_3.4.32)"]
  ]
])("a runtime Linux can't load says what is missing: %s", (output, expected) => {
  const refusal = loaderRefusal("whisper-server", `whisper-server: ${output}\n`)
  for (const text of expected) expect(refusal?.message).toContain(text)
})

test("other output is not a loader refusal", () => {
  expect(loaderRefusal("llama-server", "error: failed to load the model\n")).toBeUndefined()
})
