<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Unit: util

Small helpers the rest of the app uses. Each Go package lives at `src/<pkg>/`, its tests at `test/<pkg>/`.

## Ported

| Go                   | Effect                                                                   | Shape                                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `internal/childenv`  | `src/childenv/childenv.ts`                                               | `clean(entries)`, `cleanRecord(env)`, `withheld(name)`; pure                                                                                                                                                |
| `internal/collate`   | `src/collate/collate.ts`                                                 | `compare`, `fold`, `ORDER`; Go's table, not `localeCompare`, so both builds sort alike                                                                                                                      |
| `internal/termsafe`  | `src/termsafe/termsafe.ts`                                               | `printable`, `printableASCII`; take a string or bytes. Also `goQuote` (Go's `%q`)                                                                                                                           |
| `internal/version`   | `src/version/version.ts`                                                 | `Version`, `Commit`, `BuildDate`, `get`, `resolve`, `format` (Go's `Build.String`), `releaseBuild`                                                                                                          |
| `internal/jsjson`    | `src/jsjson/jsjson.ts`                                                   | `parse` (Result, depth limit 1000, "trailing data"), `stringify`, `indent`, `number`, `toFixed1`                                                                                                            |
| `internal/safefile`  | `src/safefile/safefile.ts`                                               | Effects: `checkOwnedRegular`, `openOwnedRegular(+Scoped)`, `readOwnedRegular`, `writePrivateAtomic`, `writePrivateChecked`, `warnRefusedWrite`, `realDir`, `publishNew`, `fullSync`; typed errors           |
| `internal/netguard`  | `src/netguard/netguard.ts`, `noauth.ts`, `addr.ts`                       | `classify`, `checkUrl`, `isBlocked`, `proxyFor`, `lookup`, `makeFetch(policy)`, `client`/`layer` (HttpClient), `UrlError`, `RedirectLimitError`; `hostIsLoopback`, `noAuthHost` (Effects), `noAuthListener` |
| `internal/netlimit`  | `src/netlimit/netlimit.ts`                                               | `ConnLimits`, `DefaultConnLimits`, `capForFileLimit`, `connKey`, `Limiter`, `handle`, `limitConnections(listener, limits, accept)`                                                                          |
| `internal/idle`      | `src/idle/idle.ts`                                                       | `timeout` (Effect, from `LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS`), `idleFetch(fetch, ms)`, `IdleTimeoutError`, `isStall`                                                                                        |
| `internal/localhttp` | `src/localhttp/localhttp.ts`, `nodeFetch.ts`                             | `makeFetch(timeoutMs)`, `client`/`layer` (HttpClient), `MAX_ANSWER`                                                                                                                                         |
| `internal/uuidv4`    | none: `crypto.randomUUID()`                                              | as PORTING.md says                                                                                                                                                                                          |
| `internal/syncfile`  | none: `fs.openSync(path, "w", 0o600)`, write, `safefile.fullSync`, close | as PORTING.md says; `safefile.writePrivateAtomic` is the usual caller-facing way                                                                                                                            |

`runtime/LlamaServer.ts` now gets a backend's environment from `childenv.cleanRecord`. `src/version.ts` moved to
`src/version/version.ts`; `main.ts`, `http/Routes.ts` and `observability/Telemetry.ts` import it from there.

## Go tests ported

All of them, as Bun tests: childenv (3), collate (1), termsafe (3), version (3), jsjson (golden, indent, trailing,
depth, the fuzz seeds as a fixed round-trip test), safefile (all of `safefile_test.go`, `sync_test.go`,
`write_test.go`, `publish_test.go`), netguard (classify, CheckURL, opt-in, connect-time check, redirects, proxy, both
families refused, all of `noauth_test.go`), netlimit (all of `connlimit_test.go`), idle (all), uuidv4 (against
`crypto.randomUUID`). The jsjson golden file is read from `internal/jsjson/testdata/golden.json`.

Not ported:

- `syncfile_test.go`: there is no module to test; it would test Node's `fs`.
- `FuzzParse` as a fuzzer: its seeds run as a plain test.
- `TestARefusalIsKeptSafelyFromEveryAttempt` (netguard): it tests Go's atomic refusal slot between Happy Eyeballs
  goroutines. Here the lookup hook judges every address of a name in one place, so there is no shared slot; the
  behaviour it guards (a name refused in both families is refused, nothing reached) is tested.
- `TestOpenOwnedRegular`'s FIFO cases run synchronously: the open is `O_NONBLOCK`, so a hang would hang the test
  rather than time out.

## Deliberate differences

- **version**: the number is Go's `0.2.0` (it was `0.2.0-effect`), so `/health` and telemetry report what Go does.
  Bun stamps nothing from version control: a build is stamped with
  `bun build --define LOCALBASE_BUILD_COMMIT='"…"' --define LOCALBASE_BUILD_DATE='"…"'` (and
  `LOCALBASE_BUILD_MODIFIED=true`); unstamped, commit and date say `unknown`, as an unstamped Go build from a
  worktree does. `goVersion` keeps its JSON name and holds `bun<version>`.
- **childenv**: the old LlamaServer regex withheld any name containing `TOKEN` etc. (so `TOKENIZERS_PARALLELISM`,
  `LLAMA_MAX_TOKENS`, `SECRETARY`); Go's whole-part rule is used now and those reach a backend, as in Go.
- **termsafe**: a JS string cannot hold invalid UTF-8, so bytes may be passed as a `Uint8Array` to get Go's `\xNN`
  per invalid byte. A lone surrogate in a string (which Go cannot have) is escaped as `\uXXXX`.
- **jsjson**: JSON.parse and JSON.stringify are the built-ins (bytes are decoded keeping a leading byte-order
  mark, so it is refused as Go refuses it); Go's `Object` (JS key order) is just a JS object, and
  `FromGo` has no counterpart. What remains is the parser's 1000 nesting limit and its "trailing data" message.
  A syntax error's message is JavaScriptCore's, not Go's.
- **netguard**: Bun's fetch cannot take a resolver and always honours `HTTP_PROXY`, so a direct request goes through
  `node:http(s)` with a `lookup` hook that judges every address a name resolves to and dials only allowed ones
  (Go judges each dial attempt in `Control`; the outcome is the same). A request with a proxy from the environment
  (`proxyFor`: Go's `ProxyFromEnvironment` rules, `NO_PROXY` included: `*`, CIDRs, addresses with or without a
  port, a name for itself and below, `.name`/`*.name` only below; non-ASCII `NO_PROXY` names are not
  IDNA-converted as Go does) uses fetch with that proxy. Redirects are
  followed by hand like Go's client: at most 10, 301/302/303 become a body-less GET, credentials are dropped for
  another host. A refusal (by `checkUrl` or at the dial) and the redirect limit reject with a `UrlError` that
  reads as Go's `*url.Error` (`Get "https://…": refusing to connect to …`, `Get "<Location>": stopped after 10
redirects`), with the reason (`BlockedError`, `RedirectLimitError`) as its cause; the URL is WHATWG's `href`
  with the password masked, so it may differ from Go's `URL.String` in small ways (a trailing `/` on a bare
  host). Other failures (a cancel, a refused connection) are passed on as node or fetch raised them. `checkUrl` takes WHATWG URLs, which normalise loose IPv4 forms themselves and refuse some hosts Go
  parses (`1.2.3.4.5`, `[fe80::1%25en0]`); a URL that doesn't parse is refused. `looseIPv4` still reads every
  form Go does and is tested directly. `NoAuthListener` takes `{ address, port }` or a socket path. `noAuthHost`
  quotes the host with `goQuote`, so its message is Go's `%q` text.
- **netlimit**: Bun.serve has no hook before HTTP, so the caps apply to a `node:net` listener whose admitted sockets
  are handed on (`httpServer.emit("connection", socket)`; Bun's `node:http` accepts that). The gateway still
  serves through `BunHttpServer`; wiring the caps in front of it is the gateway unit's choice.
- **idle**: a fetch wrapper rather than a `*http.Client` wrapper; it plugs into Effect's HttpClient through
  `FetchHttpClient.Fetch` and composes with netguard (`idleFetch(netguard.makeFetch(p), ms)`). The timeout setting
  is read through `Config` (as a string, then parsed as `strconv.Atoi` does: `1.0` or `1e3` fall back to 60s),
  which snapshots the environment, so tests pass a `ConfigProvider`.
- **localhttp**: `node:http` for the same reason as netguard: Bun's fetch would send a loopback request (and the
  instance token) through `HTTP_PROXY`. Redirects are never followed (node:http doesn't). The node:http
  requests (localhttp and netguard's direct ones) keep Go's transport limits: a 30s dial timeout, a 10s TLS
  handshake timeout and a 30s keepalive, with Go's messages (`dial tcp host:port: i/o timeout`,
  `net/http: TLS handshake timeout`). A status outside 200-599, which the `Response` constructor refuses, is
  set on the response afterwards, so a server answering 600 is seen as a 600, as in Go.
- **safefile**: synchronous `node:fs` calls inside effects, so a check and the open it guards stay back to back.
  Opens return a file descriptor (`openOwnedRegularScoped` closes it with the scope). File system failures are
  `FileSystemError` with the errno `code`; `isNotExist` is Go's `errors.Is(err, fs.ErrNotExist)`.
  Bun's `fs.fsyncSync` is a plain `fsync` on macOS (measured: about 0.03 ms a call against about 5 ms for
  Go's `Sync`), which leaves data in the drive's cache. `fullSync` therefore calls `fcntl(fd, F_FULLFSYNC)`
  through `bun:ffi` on macOS, as Go's `Sync` does, and falls back to `fsync` where that fails (Go falls back
  for `ENOTSUP`); `writePrivateAtomic` and `publishNew` (file and directory) use it. No npm dependency.

## Left undone

- No caller of the HTTPS path of netguard/localhttp is tested against a TLS server here (no TLS fixture).
- Wiring `netlimit.limitConnections` and `netguard.noAuthListener` into the gateway's listener belongs to the
  gateway unit; `idle`/`netguard` clients are ready for the install, acquire, hub and catalog-feed units.
