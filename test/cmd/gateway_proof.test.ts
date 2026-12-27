// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Ctx, type Command } from "../../src/cli/cli.ts"
import { app } from "../../src/cmd/app.ts"
import type { BunServices } from "@effect/platform-bun"
import { stopGatewayAdvice } from "../../src/cmd/gateway.ts"
import type { Owner } from "../../src/root/lock.ts"
import { capture, type Cli, run, sandbox, writeOwner } from "./harness.ts"
import { selectChat, tinyChat } from "./models.ts"

const box = sandbox()

const MODEL = "qwen3.5-4b-q4_k_m"
/** Commands that ask the running gateway something, or change something through it. */
const ASKING = ["doctor", "connect curl", `models placement ${MODEL}`]
const CHANGING = ["usage recording off", "models cancel m"]

/** What of the caller's identity a request carries. */
const credentials = (req: Request) =>
  ["x-localbase-instance-token", "authorization", "x-api-key"].flatMap((h) => req.headers.get(h) ?? []).join(" ")

const recording = async (cli: Cli) => (await cli.json("usage")).recording

// A live PID in owner.json isn't proof that the gateway it names is answering at that address, so the CLI asks
// for its instance id and root hash before it sends the instance token on any other route.
test("an impostor at the gateway's address gets no other request, and no change is made behind it", async () => {
  const cli = await box.root()
  const impostor = box.gateway(cli, {}, { instanceId: "someone-else", rootHash: "not-this-root" })
  for (const command of ASKING) await cli.ok(command)
  for (const command of CHANGING) await cli.fails("Cannot tell whether a gateway is running on this root", command)
  expect(new Set(impostor.asked)).toEqual(new Set(["GET /_localbase/instance"]))
  await box.stopServers()
  expect(await recording(cli)).toBe(true)
})

test("an owner record whose host isn't one is a refusal, not a crash", async () => {
  const cli = await box.root()
  writeOwner(cli.dir, 1, { host: "127.0.0.1\x7f" })
  for (const command of ASKING) await cli.ok(command)
})

test("a proven gateway answers the reads and makes the changes, with the instance token", async () => {
  const cli = await box.root()
  for (const id of ["first", "second"]) await tinyChat(cli.dir, id)
  await selectChat(cli, "second", "first")
  const got: Array<string> = []
  const taking = (answer: unknown) => async (req: Request) => {
    got.push(`${new URL(req.url).pathname} ${credentials(req)} ${await req.text()}`)
    return answer
  }
  box.gateway(
    cli,
    {
      "/_localbase/default-model": taking({ modelId: "second", defaults: ["second"] }),
      "/_localbase/model-context": taking({ contextLength: 12345 }),
      "/_localbase/usage": taking({ object: "usage.settings", recording: false }),
      "/_localbase/model-management": taking({ modelId: "m", state: "cancelled", detail: "Stopped." })
    },
    { logOutages: [{ log: "requests", reason: "the disk is full" }] }
  )
  expect(await cli.ok("doctor")).toContain("the disk is full")
  expect(await cli.json("connect")).toMatchObject({
    model: "second",
    context: { tokens: 12345, source: "gateway" }
  })
  expect(await cli.json("usage recording off")).toMatchObject({ via: "gateway", recording: false })
  expect(await cli.ok("models cancel m")).toContain("Stopped.")
  expect(got).toEqual([
    "/_localbase/default-model the-token ",
    "/_localbase/model-context the-token ",
    `/_localbase/usage the-token {"action":"set-recording","enabled":false}`,
    `/_localbase/model-management the-token {"action":"cancel","modelId":"m"}`
  ])
  await box.stopServers()
  expect(await recording(cli)).toBe(true)
})

test("a running gateway is told when a command changes the models or settings it holds", async () => {
  const cli = await box.root()
  await tinyChat(cli.dir, "tiny")
  const document = box.write("settings.toml", (await cli.json("config show")).document)
  let status = 200
  const told: Array<string> = []
  box.gateway(cli, {
    "/_localbase/model-management": async (req) => {
      told.push(`${credentials(req)} ${await req.text()}`)
      return Response.json({}, { status })
    }
  })
  const REFRESH = `the-token {"action":"refresh"}`
  const WARNING = "The running gateway did not take up this change"
  const changes = [
    "models install tiny",
    "configure --llm-models tiny --no-create-key",
    `config apply --restart never --file ${document}`,
    `models placement ${MODEL} --context-size 16384`,
    "models remove-entry tiny",
    "models feed use off"
  ]
  for (const command of changes) {
    expect([command, await cli.ok(command)]).toEqual([command, expect.not.stringContaining(WARNING)])
    expect([command, told.splice(0)]).toEqual([command, [REFRESH]])
  }
  status = 503
  expect(await cli.ok("models feed use default")).toContain(WARNING)
  for (const command of ["models list", "config show"]) await cli.ok(command)
  expect(told).toEqual([REFRESH])
})

test("a refusal the gateway explains is said in its words", async () => {
  const cli = await box.root()
  const refusal = { error: { message: "Nothing is installing that model." } }
  box.gateway(cli, { "/_localbase/model-management": () => Response.json(refusal, { status: 409 }) })
  await cli.fails("Nothing is installing that model.", "models cancel m")
})

test("models placement takes the gateway's word for what waits for the next load", async () => {
  const cli = await box.root()
  let pendingNextLoad = true
  const auto = { mode: "auto" }
  box.gateway(cli, {
    "/_localbase/placement-state": () => ({
      ...{ loading: false, loaded: true, resolved: auto, loadedRequest: auto, pendingNextLoad }
    })
  })
  expect(await cli.json(`models placement ${MODEL}`)).toMatchObject({ pendingNextLoad: true })
  pendingNextLoad = false
  expect(await cli.json(`models placement ${MODEL}`)).toMatchObject({ pendingNextLoad: false })
})

// Following a redirect would hand the other server the instance token, or smoke's temporary key.
test("no request to the gateway follows a redirect", async () => {
  const cli = await box.root()
  const elsewhere = box.server(() => ({ modelId: "elsewhere", defaults: ["elsewhere"], data: [], recording: false }))
  const redirect = (req: Request) => Response.redirect(elsewhere.url + new URL(req.url).pathname, 307)
  const sent: Array<string> = []
  const routes = [
    ...["default-model", "placement-state", "model-context", "usage", "model-management"].map(
      (r) => `/_localbase/${r}`
    ),
    ...["/v1/models", "/v1/chat/completions"]
  ]
  box.gateway(cli, {
    ...Object.fromEntries(
      routes.map((route) => [
        route,
        (req: Request) => {
          sent.push(`${route} ${credentials(req)}`)
          return redirect(req)
        }
      ])
    ),
    "/health": () => ({ status: "ok", version: "x", modalities: { llm: { configured: true, state: "ready" } } })
  })
  for (const command of ASKING) expect(await cli.ok(command)).not.toContain("elsewhere")
  for (const command of CHANGING) await cli.fails("(HTTP 307)", command)
  const smoke = await cli.fails("Smoke check failed", "smoke --timeout 5")
  expect(smoke.out).toContain("HTTP 307")
  expect(sent.filter((s) => s.startsWith("/v1/")).at(0)).toMatch(/Bearer lb_\S+ lb_/)
  expect(elsewhere.asked).toEqual([])
})

// Stopping the service disables it, so advice to do that has to say so, and how to undo it.
test("advice to stop the gateway fits how it was started, and its commands can be pasted", async () => {
  const owner = (serviceId: string) => ({ serviceId }) as Owner
  const service = await run(stopGatewayAdvice("/it's", owner("a-service")))
  for (const want of ["--root '/it'\\''s' stop", "disables the service", "--root '/it'\\''s' start"])
    expect(service).toContain(want)
  const foreground = await run(stopGatewayAdvice("/it's", owner("")))
  expect(foreground).toContain("Ctrl-C")
  expect(foreground).not.toContain("local-base --root")
})

test("every positional takes a value starting with a dash after the separator", async () => {
  type Cmd = Command<BunServices.BunServices>
  const a = app({ stdout: capture(), stderr: capture() })
  let got: ReadonlyArray<string> = []
  const targets: Array<Array<string>> = []
  const recordingArgs = (c: Cmd, path: ReadonlyArray<string>): Cmd => {
    const takes = (c.maxArgs ?? 0) >= 1 && c.run !== undefined
    if (takes) targets.push([...path, "--", "-AnZqiOlvvn8", ...Array.from({ length: (c.minArgs ?? 1) - 1 }, () => "x")])
    return {
      ...c,
      ...(takes ? { run: (x: Ctx) => Effect.sync(() => ((got = [...x.args]), {})) } : {}),
      ...(c.sub === undefined ? {} : { sub: c.sub.map((s) => recordingArgs(s, [...path, s.name])) })
    }
  }
  a.root = recordingArgs(a.root, [])
  expect(targets.length).toBeGreaterThanOrEqual(15)
  for (const args of targets) {
    got = []
    await run(a.run(args))
    expect({ args, first: got[0] }).toEqual({ args, first: "-AnZqiOlvvn8" })
  }
})
