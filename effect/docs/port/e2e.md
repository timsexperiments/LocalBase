<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: e2e (the black-box parity gate)

The Go end-to-end suites under `test/` (contract, system, chaos, lab, harness, guards) are not ported to Bun: they
are the specification, and they stay in Go. What this unit adds is the switch that runs them, unchanged, against the
Effect build's compiled binary, and the fixes to the Effect build they found.

## The switch: `LOCALBASE_E2E_BINARY`

Set it to a built `local-base` (the Effect one: `cd effect && bun run build` writes `effect/dist/local-base`) and
every place the suites built `cmd/localbase` runs that binary instead. Nothing a test asserts changes.

| Where                                         | What it does with the variable                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `test/harness/binary.go` (new)                | `BinaryEnv`, `ExternalBinary`, `BuildGateway(out, lab)`, `SkipIfExternalBinary`                 |
| `test/harness/harness.go` `Launch`            | copies the binary (through fsguard) where it ran `go build`; the target is still named `go`     |
| `test/system/cli_test.go` `goCLI`, `goLabCLI` | the same binary for the plain and the `localbase_lab` CLI builds                                |
| `test/lab/lab.go` `Workspace.Build`           | the same binary for the lab gateway (`race` ignored for it); `lab.External()` says it is in use |
| `test/system/upgrade_test.go` kit             | stamped builds of `effect/` with `bun build --define` (see below)                               |
| `scripts/contract.sh`                         | `LOCALBASE_CONTRACT_PACKAGES` chooses the packages (default `./test/contract ./test/system`)    |

The Effect build has no `localbase_lab` tag. Its lab seams (`LOCALBASE_LAB_HOST_FILE`, `LOCALBASE_LAB_DEBUG_ADDR`) are
on in any build not stamped as a release (cmd-core's notes), so one binary stands in for both Go builds.

The upgrade tests need binaries stamped with a version and, for most, the test signing key; a binary named by the
variable can't be restamped. With the variable set, the kit compiles `effect/` as `bun run build` does, with
`--define LOCALBASE_BUILD_VERSION=… LOCALBASE_BUILD_COMMIT=contracttest` where Go takes `-X`, and
`LOCALBASE_TEST_KEY="id:key"` standing in for the `localbase_testkey` tag and the key's `-X` together
(`src/upgrade/testkey.ts`). So those tests exercise the Effect upgrade path end to end; they need `bun` on `PATH`.

Run it:

```sh
cd effect && bun run build && cd ..
LOCALBASE_E2E_BINARY=$PWD/effect/dist/local-base go test -p 1 ./test/contract ./test/system -count=1
LOCALBASE_E2E_BINARY=$PWD/effect/dist/local-base go test ./test/lab ./test/chaos -count=1
```

## CI

`.github/workflows/effect.yml` has a `contract` job (ubuntu-latest): it compiles the Effect binary and runs
`scripts/contract.sh` with `LOCALBASE_CONTRACT_PACKAGES="./test/contract ./test/system ./test/harness ./test/lab"` and `LOCALBASE_E2E_BINARY` set, keeping a
failing run's `go test -json` stream as an artifact. The workflow's paths now include `test/contract/**`,
`test/harness/**` and `scripts/contract.sh`. The existing smoke step named the binary `dist/localbase-effect`,
which `bun run build` no longer writes since cmd-core; it now runs `dist/local-base`.

## Results against the Effect binary (macOS arm64, final binary)

Top-level tests (subtests not counted), after the fixes below. The first run, before them, had 1 failure in
contract (the harness's own unguarded-write check, on the first draft of `binary.go`), 10 in system, 1 in lab and
2 in chaos.

| Package                   | Pass | Fail | Skip | Time  |
| ------------------------- | ---- | ---- | ---- | ----- |
| `test/contract`           | 24   | 0    | 6    | 6 s   |
| `test/system`             | 86   | 0    | 5    | 338 s |
| `test/lab`                | 14   | 0    | 0    | 2 s   |
| `test/harness`, `fsguard` | 6    | 0    | 0    | <1 s  |
| `test/chaos`              | 44   | 0    | 0    | 219 s |

Contract's skips: `TestTranscriptionReal`, `TestImageReal`, `TestRetrySemantics`, `TestSpeechQwenReal`,
`TestVideoReal`, `TestClientReplay` (and the real-inference subtests of `TestChatCompletion` and `TestEmbeddings`).
System's: `TestRealCollector`, `TestServeForUI`, `TestSpeechKokoroCrispASR`, and the two Go-build tests below.

Skipped tests skip for the Go binary too: each needs an environment variable naming real models, runtimes or tools
(`LOCALBASE_CONTRACT_MODELS`, `_RUNTIMES`, `_STT_MODELS`, `_IMAGE_MODELS`, `_TTS_MODELS`, `_VIDEO_MODELS`,
`_CRISPASR`, `_OTELCOL`, `_SERVE_UI`, `LOCALBASE_REPLAY`). None was run with real models here.

The guards (`test/guards/...`: doclinks, killguard, rmguard, treewalk) read the repository's files, not a binary,
so they run the same with or without the variable; they pass.

### Not applicable to the Effect binary (skipped or gated, with why)

- `test/system` `TestTheTestKeyNeedsItsTag`: shows that Go's linker ignores an `-X` for a symbol a build without
  the `localbase_testkey` tag lacks. A Bun build has no tags or linker; `src/upgrade/testkey.ts` reads one
  `--define`, which the upgrade unit's own tests cover. Skipped (`SkipIfExternalBinary` in the kit's `compile`).
- `test/system` `TestTheReleaseShapeCarriesNoTestKey`: builds with `scripts/build.sh`'s Go flags and inspects the
  result with `go version -m`, `go tool nm` and `scripts/check-release-artifact.sh`, all about a Go binary. Skipped.
- `test/chaos` `TestDatabaseDescriptorsLevelOff`, its last check only: that the bursts grew Go's `database/sql` pool
  past `store.MaxIdleConns`. The Effect store holds a fixed set of SQLite connections, so there is no pool to fill;
  the check is gated on `!lab.External()`. The descriptor level check, the test's point, runs and passes.
- `LOCALBASE_CHAOS_RACE` / `Workspace.Build(race)`: the race detector is Go's; ignored for the Effect binary.
- `LOCALBASE_CONTRACT_COVERDIR`: Go coverage of the binary; it has no effect on the Effect binary.

## Fixes to the Effect build the gate found

| Found by                                           | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| system `TestCLI*` goldens (`init`, `configure`, …) | `conf.publicConfig`: the memory reserves are Go's `store.MemoryReserve` struct, so `{"percent":…,"minimumGb":…}` in field order, not sorted                                                                                                                                                                                                                                                                                                                |
| system `TestCLIModels`, `TestCLIOtelEnvironment`   | `memory.specsJson` (doctor's `hardware`): Go's `Specs` and `NvidiaGPU` structs, in field order                                                                                                                                                                                                                                                                                                                                                             |
| system `TestAManagementChangeKeepsARealOverride`   | `gateway/listener.ts`, `conn.ts`, `httpx/limits.ts` `discardUnread`: as an answer's header goes out, what a handler left of the body is dealt with as Go 1.26's `writeHeader` does (see below); a body that ends within 256 KiB is read and thrown away so the connection carries the next request, anything else sends `Connection: close`. Before, the gateway ended the connection without saying so, and Go's client's next POST on it failed with EOF |
| chaos `TestSlowBodies`                             | `BodyGuard.connectionGone` (`httpx/limits.ts`, called from the listener when the response closes unfinished): a read waiting on a client that left fails at once with `BodyGone` ("unexpected EOF"), as Go's read from a closed connection does, instead of waiting out the upload deadline                                                                                                                                                                |
| lab `TestGatewayRoundTrip`, chaos `TestSlowBodies` | `cmd/labdebug.ts`: `/debug/stats` `goroutines` is the number of live fibers. `liveFibers`, a `Supervisor`, counts them from start to end; `main.ts` installs it with `Effect.withSupervisor` only when the lab listener is on. It was always 0, and the lab checks there are some and that 100 held requests hold 100 of them                                                                                                                              |

The unread-body rules (`discardUnread`), from Go 1.26's `net/http` `server.go` `writeHeader` and `transfer.go`
`body.Close`: the gateway's `begin` sets `r.Body` to its guard, but `net/http` decides on its own fields,
`w.reqBody` (the `*body`) and `w.ecReader`, so the stock rules hold unchanged. A request that sent
`Expect: 100-continue` and whose body has not ended closes without reading, whether or not the 100 was sent. A
Content-Length body with 256 KiB or more still to come (what is left, touched or not) closes without reading. Any other
(less left, or chunked) is read up to 256 KiB + 1; it is kept only if it ends within that, and a failed read closes.
A review read this as "Go never takes the early-close paths, because the guard hides the `*body` and
`*expectContinueReader` from `writeHeader`". That holds for older `net/http`, which switched on `w.req.Body`'s
type; Go 1.26 does not, so those paths do run in the Go gateway and the port keeps them. The review was right that the
port had two of them wrong, fixed here: the Content-Length check used the whole length and only for an untouched body
(a touched body with much left was read 256 KiB before closing), and an Expect request whose 100 was sent was read
through instead of closed.

Bun tests added: `test/gateway/httpx/unread_body.test.ts` (a small unread body keeps the connection, a large one
closes it; each `writeHeader` path: touched bodies with much or little left, chunked within and past the bound, a
failed read, Expect with the body unread, partly read or all read, and chunked and Expect on the wire; a read fails
when the connection goes, an ended body is untouched) and a fiber-count case in
`test/cmd/labdebug.test.ts`. These change other units' code (conf, memory, gateway, cmd); their notes are theirs to
update, so the changes are listed here.

## Left undone

- The real-model and real-tool tests (the skips above) were not run against either binary: they need operator
  model files and memory windows.
- The browser and platform checks (`test/browser`, `test/platform`) are scripts and programs outside this unit's
  Go suites; they still build and drive the Go binary.
- The CI job runs only `test/contract` (as asked). `test/system`, `test/lab` and `test/chaos` pass against the
  Effect binary locally but have no CI job of their own on it.
- The CI job runs on Linux; the local results above are from macOS.
