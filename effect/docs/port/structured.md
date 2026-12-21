<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: structured

Go packages: `internal/structuredoutput`, `internal/mediacheck`. Both are pure logic, so both are plain TypeScript
functions with no services or layers.

## What was ported

| Go                                       | Effect                                                         |
| ---------------------------------------- | -------------------------------------------------------------- |
| `structuredoutput.Prepare`               | `prepare` in `src/structuredoutput/schema.ts`                  |
| `structuredoutput.Rejection`             | `StructuredOutputRejection` (`Data.TaggedError`, code+message) |
| `structuredoutput.Outcome`               | `outcome` (`"passed" \| "failed" \| "skipped"`)                |
| `validateSchema` (unexported, tested)    | `validateSchema`                                               |
| limits (`maxSchemaDepth`, …)             | exported `MAX_*` constants                                     |
| `regexp.Compile` (the `pattern` keyword) | `goRegexpCompiles` in `src/structuredoutput/re2syntax.ts`      |
| encoding/json behaviour it relies on     | `src/structuredoutput/gojson.ts`                               |
| `mediacheck.ImageMimeFromMagic`          | `imageMimeFromMagic` in `src/mediacheck/imagecheck.ts`         |
| `mediacheck.ValidatePNG` / `ValidateJPEG` | `validatePNG` / `validateJPEG` (`ImageDims \| undefined`)     |
| `mediacheck.PNGSignature`                | `PNG_SIGNATURE`                                                |

`prepare` returns `Result<JsonObject | undefined, StructuredOutputRejection>`: `undefined` when the request has no
`json_schema` response format. The gateway answers a rejection with 400, `invalid_request_error`, the rejection's code
and message, and param `response_format.json_schema.schema`; a `"failed"` outcome with 502
`structured_output_validation_failed`. That wiring belongs to the gateway-infer unit (Go `infer/chat.go` and
`infer/relay.go`); the chat slice does not call these functions yet. The image checks are used by image edits, video
references and video input in the same unit.

Go-specific behaviour that JSON.parse/JSON.stringify and RegExp do not give, reproduced on purpose:

- **`pattern`**: Go decides invalid_json_schema vs unsupported_json_schema by whether Go's RE2 parser compiles the
  pattern. JavaScript RegExp accepts a different language (lookaround, backreferences; rejects `\pL` names Go knows),
  so `re2syntax.ts` ports the failing paths of `regexp/syntax.Parse`: escapes, classes, POSIX and Unicode class names
  (the list Go 1.26 accepts, generated from Go), Perl flags, named groups, repetition operators and counts, nested
  repetition (`repeatIsValid`), parentheses, nesting height and program size.
- **Reading the answer**: like `json.Decoder`, only the first value is decoded and the answer fails unless what follows
  is whitespace, `]` or `}` (so `{"a":1}}` is read as `{"a":1}`); nesting past 10,000 fails; numbers outside float64
  range are not numbers.
- **Lone surrogates** in the schema or answer become U+FFFD, as Go's decoder makes them, so `const`, `enum`,
  property names and `maxLength` compare the same way.
- **The 256 KiB limit** measures `json.Marshal`'s output: `<`, `>`, `&`, U+2028, U+2029 cost 6 bytes, `\b`/`\f`/`\n`/
  `\r`/`\t` 2, other control characters 6, UTF-8 lengths otherwise.
- **Key order** for error messages (first unsupported keyword, first failing subschema) sorts by UTF-8 bytes, as
  `sort.Strings` does, not by UTF-16 units.
- **Prototype keys**: every lookup is an own-property lookup, so property names like `constructor` or `__proto__`
  behave as ordinary keys.
- `strictCompile` walks with an explicit stack instead of recursion (every failure is the same error, so order does not
  matter); deep `not`/`allOf` chains cannot overflow the stack.

PNG decompression uses `node:zlib` `inflateSync` with `maxOutputLength` set to the exact scanline size plus one, the
equivalent of Go's `io.LimitReader` around `zlib.NewReader`.

## Tests

- `internal/structuredoutput/schema_limits_test.go` (`TestValidationLimits`, 6 checks) →
  `test/structuredoutput/schema.test.ts`.
- The structured-output cases of `internal/gateway`: `schema_limits_test.go` (loops: 9 cases, recursion: 4,
  alternatives: 7, bounded check: 1), `gateway_test.go` `TestStructuredOutputRejections` (8) and
  `TestStructuredOutputValidatesCompletedResponse` (2), and the `FuzzStructuredOutput` seeds (8), all at the level of
  `prepare`/`outcome`, which decide those HTTP responses. The HTTP status and envelope parts stay with the gateway
  units.
- `test/structuredoutput/gojson.test.ts`: the encoding/json and regexp cases above (26 patterns), with expected values
  taken from running the Go build.
- `internal/mediacheck/imagecheck_test.go` (`TestValidatePNG`, `TestValidateJPEG`, 25 cases) →
  `test/mediacheck/imagecheck.test.ts`. The PNGs and the JPEG Go's `image/png` and `image/jpeg` encoders produce are
  stored as base64 in `test/mediacheck/goimages.ts`; the hand-assembled PNGs use `node:zlib`.

During the port the TypeScript was also compared with the Go build on about 90,000 generated schema/answer pairs and
400,000 generated patterns, with no differences; that harness is not part of the suite because it needs Go.

## Deliberate differences

- Numbers in the schema are JavaScript numbers, so the size limit counts `1.0` as `1` where Go echoes the request's
  own spelling; two out-of-range numbers (`1e400`, `2e400`) compare equal in `const`/`enum`, and `1.0` equals `1`
  inside object or array `const` values. These only matter at the exact size boundary or for literals that are not
  float64 values.
- `goRegexpCompiles` measures program size on a tree without Go's prefix factoring of alternations, and does not check
  Go's 32M-rune limit for character classes (only reachable with more than 25,000 large Unicode classes in a 256 KiB
  schema).

## Not done

Nothing in these two packages. Calling `prepare`/`outcome` from the chat route and the image checks from the image and
video routes is left to the gateway-infer unit, which owns those routes.
