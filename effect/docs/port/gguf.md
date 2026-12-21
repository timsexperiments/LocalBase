<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: gguf (`internal/gguf`, `internal/placement`)

## Ported

| Go                                 | Effect                                                         |
| ---------------------------------- | -------------------------------------------------------------- |
| `internal/gguf/gguf.go`            | `src/gguf/gguf.ts`                                             |
| `internal/placement/placement.go`  | `src/placement/placement.ts`                                   |
| `internal/placement/check.go`      | `src/placement/check.ts`                                       |
| `internal/placement/placementtest` | `test/placement/placementtest.ts` (`writeMoEGGUF`, for others) |

Everything exported that the rest of the app uses:

- gguf: `readHeader`, `readTensorTable`, `readGeometry`, `readCapabilityHeader` (Effects) and their `…Sync`
  forms; `geometryFromMetadata`, `kvCacheBytes`, `metadataPath`, `BYTES_PER_ELEMENT`, `capabilityHeaderFromValues`,
  `parseHeader` over a `ByteSource`. `ErrNestedArray` is `GgufError` with `nestedArray: true` (same message).
- placement: `resolve`, `describe`, `loadModel`/`loadModelSync`, `check`, `lastLines`, `tensorBytes`, `experts`, the
  mode/platform constants (`AUTO`, `GPU`, `CPU`, `CUSTOM`, `UNIFIED`, `DISCRETE`, `CPU_ONLY`), `WORKSPACE_BYTES`,
  `RESERVE_BYTES`, `PlacementError` (Go's `*placement.Error`: `code`, `message`), and `planJSON` (Go's JSON form of a
  `Plan`, same keys and order; `args` and `hostExperts` stay out as in Go).

Pure functions return `T | Error` (the house style of `src/runtime/Plan.ts`); the file readers have Effect wrappers
made with `Effect.fn`. All bounds are the same as Go: parse work, kept bytes (64 MiB), skipped bytes (2 GiB), key and
tensor counts, no arrays of arrays, and array reading that never recurses.

Error text matches Go, including `EOF` / `unexpected EOF`, `open|read|stat <path>: <errno text>` (Go's `*PathError`,
with Go's darwin or linux errno strings for the codes a file open, read or stat can give), every placement
refusal and mismatch message, and GB figures (`gib` rounds exact ties to even like `strconv.FormatFloat`; the MiB in
the compute-buffer mismatch rounds like `%.0f`).

## Tests

All Go tests of both packages are ported (`test/gguf/`, `test/placement/`), reading the Go test data in place
(`internal/placement/testdata`):

- `gguf_limits_test.go` (8), `tensors_test.go` (1), `gguf_fuzz_test.go` (the seeds, plus 2000 seeded mutations in
  place of `go test -fuzz`).
- `placement_test.go` (5: GPT-OSS golden, tensor bytes, dense, unified, unsupported overrides).
- `check_test.go` (12, including the real CUDA and Metal log lines and invalid UTF-8).

Added: file-reader tests (missing file, not GGUF, truncated header, shard 00001 remapping, geometry and capabilities
from a file, Effect wrappers), `lastLines`, GB rounding, `planJSON` key order, `loadModel` over `writeMoEGGUF`.

`TestDeepNestingUsesNoStack` becomes a 500,000-deep input; the reader refuses it at the first nested array, so there
is no stack to measure. `TestTensorTableDoesNotTrustItsCount` keeps Go's 8 MiB limit, but Bun has no cumulative
allocation counter like Go's `TotalAlloc`: the test bounds the growth of the JS heap (`bun:jsc` `heapSize`) and of the
native allocator (`memoryUsage().current`) from a collected heap instead. A reader that allocated from the claimed
count and freed it again before returning could pass if a collection ran in between; the parser grows the table per
entry (`tensors.push`), which the code shows directly.

Added for review findings: tensor layers past 2^53 and past int64, a non-ASCII expert name in the placement check, a
leading BOM in a key and a value, Go's `%q` for non-printable characters, and Go's errno text.

While porting, the parser, geometry, capability header and `resolve` were also compared against the Go code on
generated inputs (40,000 headers, about 2,700 with a geometry across all modelled architectures, and 20,000 placement
cases): no differences. That harness was a one-off and is not committed.

## Deliberate differences

- Header strings are decoded as UTF-8 (invalid bytes become U+FFFD; a leading BOM is kept, `ignoreBOM: true`); Go
  keeps the raw bytes. Only kept strings with invalid UTF-8 (architecture, decision type, chat templates, tensor names)
  differ. The placement check decodes the tensor names it reads from the log the same way (`decodeString`) before
  comparing them with the plan's, so a name is the same on both sides as in Go's byte comparison; two names that
  differ only in their invalid bytes would compare equal, which no real model has.
- Layer numbers in tensor names follow Go's `strconv.Atoi` with the error ignored: exact to int64, `math.MaxInt64`
  past it. Numbers above 2^53 are `bigint` map keys (`Layer = number | bigint`) so each stays its own layer.
- `geometryFromMetadata` takes a `ReadonlyMap`. Fed from JSON, it accepts number arrays where Go's `[]any` from
  `encoding/json` would not match `[]float64`; values from a GGUF file behave the same.
- 64-bit dimensions and counts are JavaScript numbers: exact to 2^53, which is beyond any real tensor.
- Go's `%q` for an unknown placement mode is ported as `quote` (strconv.Quote's escapes: `\a`…`\v`, `\xXX`,
  `\uXXXX`, `\UXXXXXXXX`). Printability uses the runtime's Unicode tables, which are newer than Go 1.25's Unicode
  15.0: compared over every code point, the only differences are about 10,600 characters assigned after 15.0, which Go
  escapes and the port prints. A lone surrogate prints as U+FFFD, as Go's JSON decoding would have made it.
- `*PathError` text for an errno code outside the table falls back to Bun's message.
- `check` reads the log as latin1, one character per byte, and uses `[\t\n\f\r ]` for RE2's `\s`, so invalid UTF-8
  and bytes 0x85/0xA0 behave as in Go.

## Not done

Nothing in these two packages. Callers (`internal/runtime`, `internal/models`, `internal/gateway`, `cmd/localbase`,
the fake backend) belong to their own units.
