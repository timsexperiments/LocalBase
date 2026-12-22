// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The command line itself: options, help, exit codes, and text that can't fake or leak anything. */
import { describe, expect, test } from "bun:test"
import { Context, Effect } from "effect"
import { App, type Command, Ctx, inputf, ReasonedError } from "../../src/cli/cli.ts"
import { Lines, TextError } from "../../src/cli/printable.ts"
import { struct } from "../../src/shared/json.ts"

const buffer = () => {
  const written = { text: "", write: (chunk: string) => void (written.text += chunk) }
  return written
}

/** An app of these commands. `run` gives its exit code and what it wrote, and `context` the last command's. */
const appOf = (commands: Command | ReadonlyArray<Command>, explainError?: (e: unknown) => unknown) => {
  const seen: { context?: Ctx } = {}
  const watched = (command: Command): Command => ({
    ...command,
    ...(command.sub && { sub: command.sub.map(watched) }),
    ...(command.run && { run: (c: Ctx) => ((seen.context = c), command.run!(c)) })
  })
  const sub = [commands].flat().map((c) => watched(c as Command))
  const run = (...args: ReadonlyArray<string>) => {
    const [stdout, stderr] = [buffer(), buffer()]
    const about = { name: "local-base", version: "1.2.3", root: { name: "", sub } }
    const app = new App({ ...about, stdout, stderr, ...(explainError && { explainError }) })
    const code = Effect.runSync(app.run([...args]) as Effect.Effect<number>)
    return { code, out: stdout.text, err: stderr.text, context: seen.context! }
  }
  return run
}

const failing = (error: unknown): Command => ({ name: "go", run: () => Effect.fail(error) })

const create = (run: Command["run"] = () => Effect.succeed({ ok: 1 })): Command => ({
  ...{ name: "keys", summary: "Keys" },
  sub: [
    {
      ...{ name: "create", summary: "Create", maxArgs: 1, run: run! },
      options: [
        { name: "name", value: "<name>" },
        { name: "scope", repeatable: true },
        { name: "auth", bool: true },
        { name: "yes", alias: "y", bool: true }
      ]
    }
  ]
})

test("options may stand anywhere, and are read by name", () => {
  const line = "keys --json create --name a --scope=x --scope y --no-auth -y pos --root=/r"
  const { code, out, context } = appOf(create())(...line.split(" "))
  expect([code, out]).toEqual([0, `{"data":{"ok":1},"ok":true}\n`])
  expect(context).toMatchObject({ args: ["pos"], global: { root: "/r", json: true } })
  expect([context.string("name"), context.strings("scope"), context.bool("yes")] as unknown).toEqual([
    ...["a", ["x", "y"], true]
  ])
  expect([context.bool("auth"), context.optBool("auth")]).toEqual([false, false])
})

test.each(["create --bogus", "create --name", "create --auth=1", "nope", "create a b"])(
  "keys %s is invalid input, exit code 2",
  (args) => {
    const { code, out } = appOf(create())("keys", ...args.split(" "), "--json")
    expect([code, JSON.parse(out)]).toMatchObject([2, { ok: false, error: { code: "invalid_input" } }])
  }
)

test("a command that fails is an operational error, exit code 1, with its message whole", () => {
  const { code, out, err } = appOf(failing(new Error("a\nb")))("go", "--json")
  expect([code, JSON.parse(out)]).toMatchObject([1, { error: { code: "operational_error", message: "a\nb" } }])
  expect(err).toContain("Error: a\\nb")
})

test("the version and help", () => {
  const run = appOf(create())
  expect(run("--version")).toMatchObject({ code: 0, out: "1.2.3\n" })
  expect(run("--json", "--version").out).toBe(`{"data":{"version":"1.2.3"},"ok":true}\n`)
  expect(run("keys", "--help")).toMatchObject({ code: 0, out: expect.stringContaining("COMMANDS") })
  const help = run("keys", "create", "--help").out
  for (const line of [
    "USAGE local-base keys create [OPTIONS]",
    "             --json    Emit machine-readable JSON",
    "      --name=<name>",
    "    --scope=<value>",
    "          -y, --yes"
  ]) {
    expect(help).toContain(line)
  }
})

describe("a value that starts with a dash", () => {
  const command = (idArg: boolean): Command => ({
    ...{ name: "show", usage: "<id>", minArgs: 1, maxArgs: 1, idArg, run: () => Effect.succeed({}) },
    options: [{ name: "flag", bool: true }]
  })

  test("needs -- before it, which a refusal says", () => {
    const run = appOf(command(false))
    expect(run("show", "--", "-AnZ")).toMatchObject({ code: 0, context: { args: ["-AnZ"] } })
    const refused = run("show", "-AnZ")
    expect(refused.code).toBe(2)
    expect(refused.err).toContain("Unknown option")
    expect(refused.err).toContain("write -- before it")
  })

  test("is taken as an id where one is expected, unless it is an option", () => {
    const run = appOf(command(true))
    for (const id of ["-AnZ", "--AnZ", "-x=y"]) {
      for (const args of [[id], ["--", id]])
        expect(run("show", ...args)).toMatchObject({ code: 0, context: { args: [id] } })
    }
    const { code, context } = run("show", "--flag", "abc")
    expect([code, context.bool("flag"), context.args[0]]).toEqual([0, true, "abc"])
    expect(run("show", "-a", "-b").code).toBe(2)
  })
})

test("a command that runs may have subcommands, and keeps every other word", () => {
  const ran: Array<string> = []
  const note = (name: string) => (c: Ctx) => Effect.sync(() => void ran.push([name, ...c.args].join(":")))
  const run = appOf({ name: "usage", maxArgs: 1, run: note("usage"), sub: [{ name: "clear", run: note("clear") }] })
  for (const args of [[], ["clear"], ["other"]]) expect(run("usage", ...args).code).toBe(0)
  expect(ran).toEqual(["usage", "clear", "usage:other"])
})

test("a command has the services of whoever runs the app", () => {
  class Marker extends Context.Service<Marker, string>()("test/Marker") {}
  let got = ""
  const go: Command<Marker> = { name: "go", run: () => Effect.map(Marker, (marker) => void (got = marker)) }
  const [stdout, stderr] = [buffer(), buffer()]
  const app = new App<Marker>({ name: "x", version: "1", root: { name: "", sub: [go] }, stdout, stderr })
  Effect.runSync(app.run(["go"]).pipe(Effect.provideService(Marker, "set")))
  expect(got).toBe("set")
})

test("a failure can be explained in plainer words, and a mistake in the command keeps its own", () => {
  const raw = new Error("raw failure")
  const run = (error: unknown, ...args: ReadonlyArray<string>) =>
    appOf(failing(error), (e) =>
      e === raw ? new ReasonedError({ err: new Error("plain words"), reason: "named" }) : e
    )("go", ...args)
  const explained = run(raw)
  expect([explained.code, explained.err]).toEqual([1, expect.stringMatching(/plain words[^]*Reason: named/)])
  expect(explained.err).not.toContain("raw failure")
  expect(JSON.parse(run(raw, "--json").out)).toMatchObject({ error: { reason: "named" } })
  expect(run(new Error("another failure"))).toMatchObject({ code: 1, err: expect.stringContaining("another failure") })
  expect(run(inputf("bad input"))).toMatchObject({ code: 2, err: expect.stringContaining("bad input") })
})

const HOSTILE = "x\x1b[2K\ny"
const ESCAPED = "x\\x1b[2K\\ny"

class Named {
  toString() {
    return HOSTILE
  }
}

test.each<[string, unknown, string]>([
  ["text", HOSTILE, ESCAPED],
  ["an error", new Error(HOSTILE), ESCAPED],
  ["an object with its own text", new Named(), ESCAPED],
  ["bytes", new TextEncoder().encode(HOSTILE), ESCAPED],
  ["a list", [HOSTILE], `[${ESCAPED}]`],
  ["a record", { k: HOSTILE }, `{k:${ESCAPED}}`],
  ["numbers", [1, 2], "[1 2]"],
  ["nothing", null, "none"],
  ["lines the program wrote", new Lines("one\x1b[2K\ntwo"), "one\\x1b[2K\ntwo"],
  ["harmless text", "日本語 and a written \\x1b", "日本語 and a written \\x1b"]
])("printing %s escapes the value, and never the program's own text", (_, value, expected) => {
  const [stdout, stderr] = [buffer(), buffer()]
  const c = new Ctx({ root: "", json: false, nonInteractive: false }, stdout, stderr)
  c.info`a\tb ${value}`
  c.out`a\tb ${value}`
  c.error`a\tb ${value}`
  expect([stdout.text, stderr.text]).toEqual([`a\tb ${expected}\n`.repeat(2), `a\tb ${expected}\n`])
})

test.each<[string, unknown, string]>([
  ["control sequences", new Error("x\x1b[2K\nFAKE"), "x\\x1b[2K\\nFAKE"],
  ["them in a mistake", inputf("x\x1b[2K\nFAKE"), "x\\x1b[2K\\nFAKE"],
  ["a title sequence", new Error("at /a\x1b]0;x\x07b"), "at /a\\x1b]0;x\\x07b"],
  ["a bare escape", new Error("at /a\x1bb"), "at /a\\x1bb"],
  ["a C1 control", new Error("at /a\x9b1Ab"), "at /a\\x9b1Ab"],
  ["a secret", new Error("x\x1b[2Ky token=abcdef"), "xy token=[REDACTED]"],
  ["a request", new Error('refused {"input": "a private question"}'), "[REDACTED REQUEST OR MODEL CONTENT]"],
  ["lines the program wrote", new TextError({ text: "one\n  two" }), "one\n  two"],
  [
    "them around such lines",
    new Error("from x\nFAKE: one\ntwo", { cause: new TextError({ text: "one\ntwo" }) }),
    "from x\\nFAKE: one\ntwo"
  ]
])("an error with %s is one message, escaped and redacted", (_, error, expected) => {
  expect(appOf(failing(error))("go").err).toStartWith(`Error: ${expected}`)
})

test("a streaming command's error is an event, redacted and cut like any other", () => {
  const error = new Error(`it said: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789 ${"x".repeat(5000)}`)
  const stream = (c: Ctx) => Effect.suspend(() => (c.streaming(), Effect.fail(error)))
  const { code, out } = appOf({ name: "stream", run: stream })("--json", "stream")
  const line = JSON.parse(out) as { error: { message: string } }
  expect([code, line]).toMatchObject([1, { event: "error", error: { code: "operational_error" } }])
  expect(line.error.message).not.toContain("sk-abcdefghij")
  expect(line.error.message.length).toBeLessThanOrEqual(2048)
})

test("JSON sorts a plain object's keys, and keeps a struct's order", () => {
  const list = (c: Ctx) => {
    c.streaming()
    c.line({ z: 1, a: { "9": 1, "10": 2, b: "<" }, list: [struct({ name: "x", id: 1 })] })
    return Effect.succeed(undefined)
  }
  expect(appOf({ name: "list", run: list })("list").out).toBe(
    `{"a":{"10":2,"9":1,"b":"\\u003c"},"list":[{"name":"x","id":1}],"z":1}\n`
  )
})

test.each([
  ["9007199254740991", 9007199254740991],
  ["9007199254740993", undefined],
  [" 5 ", 5],
  ["-0", 0],
  ["+7", 7],
  ["1.0", undefined]
])("the integer option %p is %p", (value, expected) => {
  const list: Command = {
    ...{ name: "list", options: [{ name: "limit", value: "<n>" }] },
    run: (c) => c.int("limit").pipe(Effect.map((limit) => ({ limit })))
  }
  const { code, out, err } = appOf(list)("list", "--json", `--limit=${value}`)
  if (expected === undefined) expect([code, err]).toEqual([2, expect.stringContaining("--limit must be an integer")])
  else expect(out).toBe(`{"data":{"limit":${expected}},"ok":true}\n`)
})
