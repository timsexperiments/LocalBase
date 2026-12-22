// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test"
import { Context, Effect } from "effect"
import { App, type Command, Ctx, inputf, ReasonedError } from "../../src/cli/cli.ts"
import { Lines, TextError } from "../../src/cli/printable.ts"
import { struct } from "../../src/shared/json.ts"

class Buffer {
  text = ""
  write(chunk: string): void {
    this.text += chunk
  }
  reset(): void {
    this.text = ""
  }
}

/** An app over these commands, writing to buffers. */
const appOf = <R = never>(
  commands: ReadonlyArray<Command<R>>,
  options: { explainError?: (e: unknown) => unknown } = {}
) => {
  const out = new Buffer()
  const err = new Buffer()
  const root = { name: "", sub: commands }
  return {
    app: new App<R>({ name: "local-base", version: "1.2.3", root, stdout: out, stderr: err, ...options }),
    out,
    err
  }
}

const run = <R>(app: App<R>, args: Array<string>) => Effect.runSync(app.run(args) as Effect.Effect<number>)

const testApp = (runFn: Command["run"]) => {
  const leaf: Command = {
    name: "create",
    summary: "Create",
    maxArgs: 1,
    ...(runFn === undefined ? {} : { run: runFn }),
    options: [
      { name: "name", value: "<name>" },
      { name: "scope", repeatable: true },
      { name: "auth", bool: true },
      { name: "yes", alias: "y", bool: true }
    ]
  }
  return appOf([{ name: "keys", summary: "Keys", sub: [leaf] }])
}

test("options may appear anywhere and are read by name", () => {
  let got: Ctx | undefined
  const { app, out } = testApp((c) => {
    got = c
    return Effect.succeed({ ok: 1 })
  })
  const code = run(app, [
    "keys",
    "--json",
    "create",
    "--name",
    "a",
    "--scope=x",
    "--scope",
    "y",
    "--no-auth",
    "-y",
    "pos",
    "--root=/r"
  ])
  expect(code).toBe(0)
  if (got === undefined) throw new Error("not run")
  expect(got.string("name")).toBe("a")
  expect(got.strings("scope").join(",")).toBe("x,y")
  expect(got.bool("auth")).toBe(false)
  expect(got.bool("yes")).toBe(true)
  expect(got.optBool("auth")).toBe(false)
  expect(got.global.root).toBe("/r")
  expect(got.global.json).toBe(true)
  expect(got.args[0]).toBe("pos")
  expect(out.text).toBe(`{"data":{"ok":1},"ok":true}\n`)
})

test.each([
  ["an unknown option", ["keys", "create", "--bogus"]],
  ["a missing value", ["keys", "create", "--name"]],
  ["a value for a flag", ["keys", "create", "--auth=1"]],
  ["an unknown command", ["keys", "nope"]],
  ["too many arguments", ["keys", "create", "a", "b"]]
])("%s is invalid input", (_name, args) => {
  const { app, out } = testApp(() => Effect.succeed(undefined))
  expect(run(app, [...args, "--json"])).toBe(2)
  expect(out.text).toContain(`"code":"invalid_input"`)
})

test("a failing command is an operational error", () => {
  const { app, out } = testApp(() => Effect.fail(new Error("boom")))
  expect(run(app, ["keys", "create", "--json"])).toBe(1)
  expect(out.text).toContain("operational_error")
})

test("help and version", () => {
  const { app, out } = testApp(undefined)
  expect(run(app, ["--version"])).toBe(0)
  expect(out.text.trim()).toBe("1.2.3")
  out.reset()
  expect(run(app, ["keys", "--help"])).toBe(0)
  expect(out.text).toContain("COMMANDS")
  out.reset()
  run(app, ["--json", "--version"])
  expect(out.text).toBe(`{"data":{"version":"1.2.3"},"ok":true}\n`)
})

test("help text layout", () => {
  const { app } = testApp(undefined)
  const leaf = app.root.sub?.[0]?.sub?.[0]
  if (leaf === undefined) throw new Error("no leaf")
  expect(app.help(leaf, ["keys", "create"])).toBe(
    [
      "Create",
      "",
      "USAGE local-base keys create [OPTIONS]",
      "",
      "OPTIONS",
      "",
      "      --root=<path>    LocalBase data directory",
      "  --non-interactive    Never open interactive prompts",
      "             --json    Emit machine-readable JSON",
      "      --name=<name>    ",
      "    --scope=<value>    ",
      "             --auth    ",
      "          -y, --yes    ",
      "",
      "License: AGPL-3.0-or-later · Source: https://github.com/timsexperiments/LocalBase"
    ].join("\n")
  )
})

// An id can start with '-'. `--` always makes the next token a value, and a command that declares
// its one positional as an id takes a token that is no option as that id.
test("values that start with a dash", () => {
  const go = (cmd: Command, ...args: Array<string>) => {
    let got: Ctx | undefined
    const { app, out, err } = appOf([
      {
        ...cmd,
        run: (c) => {
          got = c
          return Effect.succeed({})
        }
      }
    ])
    const code = run(app, [cmd.name, ...args])
    return { c: got, code, msg: out.text + err.text }
  }
  const plain = (): Command => ({
    name: "plain",
    usage: "<id>",
    minArgs: 1,
    maxArgs: 1,
    options: [{ name: "flag", bool: true }]
  })
  const id = (): Command => ({ ...plain(), name: "id", idArg: true })
  let r = go(plain(), "--", "-AnZqiOlvvn8")
  expect(r.code).toBe(0)
  expect(r.c?.args[0]).toBe("-AnZqiOlvvn8")
  r = go(plain(), "-AnZqiOlvvn8")
  expect(r.code).not.toBe(0)
  expect(r.msg).toContain("write -- before it")
  expect(r.msg).toContain("Unknown option")
  for (const v of ["-AnZqiOlvvn8", "--AnZqiOlvvn8", "-x=y"]) {
    r = go(id(), v)
    expect(r.code).toBe(0)
    expect(r.c?.args[0]).toBe(v)
    r = go(id(), "--", v)
    expect(r.code).toBe(0)
    expect(r.c?.args[0]).toBe(v)
  }
  // A real option stays an option, and a second token is still too many.
  r = go(id(), "--flag", "abc")
  expect(r.code).toBe(0)
  expect(r.c?.bool("flag")).toBe(true)
  expect(r.c?.args[0]).toBe("abc")
  expect(go(id(), "-a", "-b").code).not.toBe(0)
})

// A runnable command can also have subcommands: a known name goes to the subcommand, and anything
// else stays the parent's argument.
test("a runnable command can have subcommands", () => {
  const ran: Array<string> = []
  const sub: Command = { name: "clear", run: () => Effect.sync(() => void ran.push("clear")) }
  const parent: Command = {
    name: "usage",
    maxArgs: 1,
    sub: [sub],
    run: (c) => Effect.sync(() => void ran.push("usage:" + c.args.join(",")))
  }
  const { app: a } = appOf([parent])
  for (const args of [["usage"], ["usage", "clear"], ["usage", "other"]]) expect(run(a, args)).toBe(0)
  expect(ran.join("|")).toBe("usage:|clear|usage:other")
})

class Marker extends Context.Service<Marker, string>()("test/Marker") {}

// A command runs in the fiber that runs the App, so it has that fiber's services.
test("a command gets the services of whoever runs the app", () => {
  let got = ""
  const { app } = appOf<Marker>([
    {
      name: "x",
      run: () =>
        Effect.gen(function* () {
          got = yield* Marker
        })
    }
  ])
  Effect.runSync(app.run(["x"]).pipe(Effect.provideService(Marker, "set")))
  expect(got).toBe("set")
})

test("explainError changes what a failure says", () => {
  const failing = new Error("raw failure")
  const app = (fail: unknown) =>
    appOf([{ name: "go", run: () => Effect.fail(fail) }], {
      explainError: (e) => (e === failing ? new ReasonedError({ err: new Error("plain words"), reason: "named" }) : e)
    })
  const human = app(failing)
  expect(run(human.app, ["go"])).toBe(1)
  expect(human.err.text).toContain("plain words")
  expect(human.err.text).toContain("Reason: named")
  expect(human.err.text).not.toContain("raw failure")
  const machine = app(failing)
  expect(run(machine.app, ["--json", "go"])).toBe(1)
  expect(machine.out.text).toContain(`"reason":"named"`)
  // Anything else, and a mistake in the command line, keep their own words.
  const other = app(new Error("another failure"))
  run(other.app, ["go"])
  expect(other.err.text).toContain("another failure")
  const input = app(inputf("bad input"))
  expect(run(input.app, ["go"])).not.toBe(1)
  expect(input.err.text).toContain("bad input")
})

// Values are escaped wherever Info and Error are given one, and the template's text is left alone.
describe("info, error and out escape values only", () => {
  const hostile = "x\x1b[2K\ny"
  const want = "x\\x1b[2K\\ny"
  class Stringer {
    constructor(readonly s: string) {}
    toString() {
      return this.s
    }
  }
  const cases: Array<[string, (c: Ctx, f: "info" | "error" | "out") => void, string]> = [
    ["string", (c, f) => c[f]`a\tb ${hostile}`, "a\tb " + want],
    ["error", (c, f) => c[f]`${new Error(hostile)}`, want],
    ["stringer", (c, f) => c[f]`${new Stringer(hostile)}`, want],
    ["bytes", (c, f) => c[f]`${new TextEncoder().encode(hostile)}`, want],
    ["strings", (c, f) => c[f]`${[hostile]}`, "[" + want + "]"],
    ["map", (c, f) => c[f]`${{ k: hostile }}`, "{k:" + want + "}"],
    ["number", (c, f) => c[f]`${42}`, "42"],
    ["numbers", (c, f) => c[f]`${[1, 2]}`, "[1 2]"],
    ["nothing", (c, f) => c[f]`${null}`, "none"],
    ["lines", (c, f) => c[f]`${new Lines("one\x1b[2K\ntwo")}`, "one\\x1b[2K\ntwo"],
    ["plain stays", (c, f) => c[f]`${"日本語 and a written \\x1b"}`, "日本語 and a written \\x1b"]
  ]
  for (const [name, write, expected] of cases) {
    test(name, () => {
      const stdout = new Buffer()
      const stderr = new Buffer()
      const c = new Ctx({ root: "", json: false, nonInteractive: false }, stdout, stderr)
      write(c, "info")
      write(c, "error")
      write(c, "out")
      expect(stderr.text).toBe(expected + "\n")
      expect(stdout.text).toBe(expected + "\n" + expected + "\n")
    })
  }
})

// An error can't fake a line of the output, unless this program wrote the line.
test("a failed command prints one escaped message", () => {
  const hostile = "x\x1b[2K\nFAKE"
  const cases: Array<[string, unknown, string]> = [
    ["plain", new Error(hostile), "Error: x\\x1b[2K\\nFAKE"],
    ["input", inputf(hostile), "Error: x\\x1b[2K\\nFAKE"],
    ["text", new TextError({ text: "one\n  two" }), "Error: one\n  two"],
    ["a sequence redaction removes", new Error("at /a\x1b[2Kb"), "Error: at /a\\x1b[2Kb"],
    ["osc", new Error("at /a\x1b]0;x\x07b"), "Error: at /a\\x1b]0;x\\x07b"],
    ["bare esc", new Error("at /a\x1bb"), "Error: at /a\\x1bb"],
    ["c1", new Error("at /a\x9b1Ab"), "Error: at /a\\x9b1Ab"],
    ["a secret stays redacted", new Error("x\x1b[2Ky token=abcdef"), "Error: xy token=[REDACTED]"],
    [
      "wrapped",
      new Error(`from ${hostile}: one\ntwo`, { cause: new TextError({ text: "one\ntwo" }) }),
      "Error: from x\\x1b[2K\\nFAKE: one\ntwo"
    ]
  ]
  for (const [name, error, expected] of cases) {
    const { app, err } = appOf([{ name: "go", run: () => Effect.fail(error) }])
    run(app, ["go"])
    expect({ name, got: err.text.replace(/\n+$/, "").startsWith(expected) }).toEqual({ name, got: true })
  }
})

// A script comparing the message in the envelope still gets it as it was.
test("the envelope keeps the message as it was", () => {
  const { app, out, err } = appOf([{ name: "go", run: () => Effect.fail(new Error("a\nb")) }])
  run(app, ["--json", "go"])
  expect(out.text).toContain(`"a\\nb"`)
  expect(err.text).toContain("Error: a\\nb")
})

// A streaming command's error is bounded and redacted like every other CLI error.
test("a streaming error is redacted like any other", () => {
  const secret = "Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789"
  const cmd: Command = {
    name: "stream",
    run: (c) =>
      Effect.suspend(() => {
        c.streaming()
        return Effect.fail(new Error("the backend said: " + secret + " " + "x".repeat(5000)))
      })
  }
  const { app, out } = appOf([cmd])
  expect(run(app, ["--json", "stream"])).toBe(1)
  const line = JSON.parse(out.text.trim()) as { event: string; error: Record<string, string> }
  expect(line.event).toBe("error")
  const msg = line.error["message"] ?? ""
  expect(msg).not.toContain("sk-abcdefghij")
  expect(Array.from(msg).length).toBeLessThanOrEqual(2048)
  expect(out.text.startsWith(`{"error":{"code":"operational_error","message":`)).toBe(true)
})

describe("JSON output and integer options", () => {
  const intApp = (runFn: Command["run"]) =>
    appOf([
      { name: "list", summary: "List", options: [{ name: "limit", value: "<n>" }], ...(runFn ? { run: runFn } : {}) }
    ])

  test("a plain object's keys are sorted, a struct keeps its order", () => {
    const { app, out } = intApp((c) => {
      c.streaming()
      c.line({ z: 1, a: { "9": 1, "10": 2, b: "<" } })
      return Effect.succeed(undefined)
    })
    expect(run(app, ["list"])).toBe(0)
    expect(out.text).toBe(`{"a":{"10":2,"9":1,"b":"\\u003c"},"z":1}\n`)
    const s = intApp(() => Effect.succeed({ list: [struct({ name: "x", id: 1 })], b: true }))
    expect(run(s.app, ["list", "--json"])).toBe(0)
    expect(s.out.text).toBe(`{"data":{"b":true,"list":[{"name":"x","id":1}]},"ok":true}\n`)
  })

  test.each([
    ["9007199254740991", 9007199254740991],
    ["9007199254740993", undefined],
    [" 5 ", 5],
    ["-0", 0],
    ["+7", 7],
    ["1.0", undefined]
  ])("integer option %p", (value, want) => {
    let got: number | undefined
    const { app, err } = intApp((c) =>
      c.int("limit").pipe(
        Effect.map((n) => {
          got = n
          return undefined
        })
      )
    )
    const code = run(app, ["list", `--limit=${value}`])
    if (want === undefined) {
      expect(code).toBe(2)
      expect(err.text).toContain("--limit must be an integer")
    } else {
      expect(code).toBe(0)
      expect(Object.is(got, want)).toBe(true)
    }
  })
})
