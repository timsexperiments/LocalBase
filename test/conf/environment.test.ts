// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The environment variables: which values each refuses, and which settings they replace for a run. */
import { expect, test } from "bun:test"
import { ConfigProvider, Effect, Redacted, Result } from "effect"
import { resolve } from "node:path"
import { applyEnv } from "../../src/conf/env.ts"
import {
  checkEnvironment,
  environment,
  variablesForService,
  readVariable,
  readVariables,
  variables
} from "../../src/conf/environment.ts"
import { emptyConfig } from "../../src/store/config.ts"
import { runApp, sandbox } from "../cmd/harness.ts"

const box = sandbox()

const given = <A, E>(env: Record<string, string>, effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.result, Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))), Effect.runSync)

const problem = (r: Result.Result<unknown, { readonly message: string }>) =>
  Result.isFailure(r) ? r.failure.message : "accepted"

test("each variable is defined once and, when unset, falls back without an error", () => {
  const names = variables.map((v) => v.name)
  expect(names).toEqual([...new Set(names)])
  expect(problem(given({}, readVariables(environment)))).toBe("accepted")
})

test.each([
  ["LOCALBASE_HOST", "PLANTED host", "must be a host name without whitespace"],
  ["LOCALBASE_PORT", "PLANTED", "must be an integer from 1 to 65535"],
  ["LOCALBASE_LLM_PORT", "65536", "must be an integer from 1 to 65535"],
  ["LOCALBASE_CTX_SIZE", "2047", "must be an integer from 2048 to 2147483647"],
  ["LOCALBASE_DOWNLOAD_IDLE_TIMEOUT_MS", "-5", "must be an integer of 1 or more"],
  ["LOCALBASE_GPU_WORKING_SET_GB", "Infinity", "must be a number of GiB above 0"],
  ["LOCALBASE_DOWNLOAD_CA_FILE", "/PLANTED.pem", "must be a PEM file of certificates that can be read"],
  [
    "LOCALBASE_CATALOG_FEED_URL",
    "http://PLANTED.example/feed.json",
    "must use https:// (plain http:// is allowed only for localhost)"
  ],
  ["HF_ENDPOINT", "ftp://PLANTED", "must be an http or https URL"],
  ["OTEL_EXPORTER_OTLP_PROTOCOL", "PLANTED", "must be http/protobuf"],
  ["OTEL_EXPORTER_OTLP_HEADERS", "authorization=%PLANTED", "OTLP header 1 is not valid percent-encoding."],
  ["OTEL_EXPORTER_OTLP_TRACES_HEADERS", "PLANTED name=1", "OTLP header 1 has an invalid name."]
])("%s=%s is refused by name, without its value", (name, value, want) => {
  expect(problem(given({ [name]: value }, readVariables(environment)))).toBe(`${name}: ${want}`)
})

test("space around an address is ignored", () => {
  const read = readVariable(environment.catalogFeedUrl)
  expect(given({ LOCALBASE_CATALOG_FEED_URL: " off " }, read)).toEqual(Result.succeed("off"))
})

test("a secret stays redacted when printed", () => {
  const key = given({ LOCALBASE_API_KEY: "PLANTED" }, readVariable(environment.apiKey))
  if (Result.isFailure(key) || key.success === undefined) throw new Error("no key")
  expect(Redacted.value(key.success)).toBe("PLANTED")
  expect(String(key.success) + JSON.stringify(key.success)).not.toContain("PLANTED")
})

test("a command names every invalid LOCALBASE_* variable, and leaves OTEL_* to those that export", () => {
  const env = { LOCALBASE_PORT: "x", LOCALBASE_STT_PORT: "0", OTEL_TRACES_SAMPLER: "x" }
  expect(problem(given(env, checkEnvironment))).toBe(
    "LOCALBASE_PORT: must be an integer from 1 to 65535; LOCALBASE_STT_PORT: must be an integer from 1 to 65535"
  )
})

test("an invalid variable stops a command as bad input, but not its help", async () => {
  process.env["LOCALBASE_PORT"] = "x"
  try {
    const refused = await runApp(["--root", box.path(), "configure"])
    expect(refused.code).toBe(2)
    expect(refused.out).toContain("LOCALBASE_PORT: must be an integer from 1 to 65535")
    expect((await runApp(["configure", "--help"])).code).toBe(0)
  } finally {
    delete process.env["LOCALBASE_PORT"]
  }
})

test("a service definition carries only the OTEL_* variables, the key file and the card memory switch that are set", () => {
  const env = { OTEL_TRACES_SAMPLER: "always_on", OTEL_SERVICE_NAME: "other", LOCALBASE_PORT: "25201" }
  expect(given(env, variablesForService)).toEqual(Result.succeed({ OTEL_TRACES_SAMPLER: "always_on" }))
  expect(given({ LOCALBASE_SECRETS_KEY_FILE: "keys/k" }, variablesForService)).toEqual(
    Result.succeed({ LOCALBASE_SECRETS_KEY_FILE: resolve("keys/k") })
  )
  const own = { GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM: "0" }
  expect(given({ ...own, GGML_VK_OTHER: "1" }, variablesForService)).toEqual(Result.succeed(own))
})

test.each([
  [{ LOCALBASE_HOST: "g.example" }, { gatewayHost: "g.example" }],
  [{ LOCALBASE_PORT: "8080" }, { gatewayPort: 8080 }],
  [{ LOCALBASE_LLM_HOST: "l.example" }, { llmHost: "l.example" }],
  [{ LOCALBASE_LLM_PORT: "8081" }, { llmPort: 8081 }],
  [{ LOCALBASE_STT_HOST: "s.example" }, { sttHost: "s.example" }],
  [{ LOCALBASE_STT_PORT: "8082" }, { sttPort: 8082 }],
  [{ LOCALBASE_CTX_SIZE: "4096" }, { ctxSize: 4096 }],
  [{ LOCALBASE_HOST: "", LOCALBASE_CTX_SIZE: "" }, {}],
  [{ LOCALBASE_HOST: "g.example", LOCALBASE_CTX_SIZE: "100" }, {}]
])("%p replaces only %p", (env, want) => {
  const saved = { gatewayHost: "g", gatewayPort: 1, llmHost: "l", llmPort: 2, sttHost: "s", sttPort: 3, ctxSize: 4 }
  const cfg = { ...emptyConfig(), ...saved }
  given(env as Record<string, string>, applyEnv(cfg))
  expect(cfg).toEqual({ ...emptyConfig(), ...saved, ...want })
})
