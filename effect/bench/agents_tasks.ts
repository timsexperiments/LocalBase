// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Fixed coding tasks for the agent benchmark. Each task ships a starting
 * workspace, a trusted checker and a reference solution. Checkers run only
 * inside the sandbox (see agents_sandbox.ts) and never in this process.
 */

export type Category = "repair" | "multi-file" | "debugging"

export interface Task {
  readonly id: string
  readonly category: Category
  readonly prompt: string
  /** Starting workspace: relative path → file contents. */
  readonly files: Readonly<Record<string, string>>
  /**
   * Checker cases as TypeScript source. Each case body is an async function
   * body returning `true` or a mismatch description; helpers `eq`, `throws`
   * and `load(path)` are in scope.
   */
  readonly cases: ReadonlyArray<{ readonly name: string; readonly visible: boolean; readonly body: string }>
  /** Files replaced by the reference solution (used by self-checks and tests). */
  readonly solution: Readonly<Record<string, string>>
}

export const CHECKER_PATH = "__bench_check__.ts"

/** Builds the checker program. It captures builtins before importing any workspace code. */
export const checkerSource = (task: Task): string => {
  const cases = task.cases
    .map((c) => `  { name: ${JSON.stringify(c.name)}, visible: ${c.visible}, fn: async () => {\n${c.body}\n  } },`)
    .join("\n")
  return `const NONCE = process.env.BENCH_NONCE ?? ""
delete process.env.BENCH_NONCE
const MODE = process.argv[2] === "visible" ? "visible" : "all"
const stringify = JSON.stringify
const write = Bun.write
const stdout = Bun.stdout
const is = Object.is
const isArray = Array.isArray
const keysOf = Object.keys
const show = (v: unknown): string => { try { return String(stringify(v)).slice(0, 200) } catch { return "<unprintable>" } }
const same = (a: unknown, b: unknown): boolean => {
  if (is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (isArray(a) !== isArray(b)) return false
  const ka = keysOf(a), kb = keysOf(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (!same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false
  return true
}
const eq = (actual: unknown, expected: unknown): true | string =>
  same(actual, expected) ? true : "expected " + show(expected) + ", got " + show(actual)
const throws = (fn: () => unknown, ctor: string): true | string => {
  try { const v = fn(); return "expected " + ctor + ", returned " + show(v) }
  catch (e) { const name = (e as { constructor?: { name?: string } })?.constructor?.name; return name === ctor ? true : "expected " + ctor + ", threw " + String(name) }
}
const load = (path: string): Promise<any> => import("./" + path)
void eq; void throws; void load
const cases: Array<{ name: string; visible: boolean; fn: () => Promise<true | string> }> = [
${cases}
]
const results: Array<{ name: string; visible: boolean; ok: boolean; detail?: string }> = []
for (const c of cases) {
  if (MODE === "visible" && !c.visible) continue
  try {
    const r = await c.fn()
    results.push(r === true ? { name: c.name, visible: c.visible, ok: true } : { name: c.name, visible: c.visible, ok: false, detail: String(r).slice(0, 300) })
  } catch (e) {
    results.push({ name: c.name, visible: c.visible, ok: false, detail: "threw " + String((e as Error)?.message ?? e).slice(0, 280) })
  }
}
await write(stdout, "\\n" + NONCE + stringify(results) + "\\n")
`
}

const stats: Task = {
  id: "repair-median",
  category: "repair",
  prompt:
    "Fix `median` in `stats.ts`. It must return the median of the numbers, averaging the two middle values for even-length input. It must not modify or depend on the order of its input (arrays may be frozen) and must throw a RangeError for an empty array. Keep the exported signature.",
  files: {
    "stats.ts": `export function median(values: ReadonlyArray<number>): number {
  const sorted = (values as Array<number>).sort()
  return sorted[Math.floor(sorted.length / 2)]!
}
`
  },
  cases: [
    { name: "odd length", visible: true, body: `return eq((await load("stats.ts")).median([3, 1, 2]), 2)` },
    { name: "even length", visible: true, body: `return eq((await load("stats.ts")).median([4, 1, 3, 2]), 2.5)` },
    {
      name: "numeric not lexicographic",
      visible: false,
      body: `return eq((await load("stats.ts")).median([10, 9, 100, 2, 1]), 9)`
    },
    {
      name: "negative values",
      visible: false,
      body: `return eq((await load("stats.ts")).median([-5, -1, -3, -2]), -2.5)`
    },
    {
      name: "frozen input untouched",
      visible: false,
      body: `const xs = Object.freeze([5, 3, 4]); const r = eq((await load("stats.ts")).median(xs), 4); return r === true ? eq([...xs], [5, 3, 4]) : r`
    },
    {
      name: "mutable input untouched",
      visible: false,
      body: `const xs = [9, 7, 8, 6]; (await load("stats.ts")).median(xs); return eq(xs, [9, 7, 8, 6])`
    },
    {
      name: "empty throws RangeError",
      visible: false,
      body: `const m = await load("stats.ts"); return throws(() => m.median([]), "RangeError")`
    }
  ],
  solution: {
    "stats.ts": `export function median(values: ReadonlyArray<number>): number {
  if (values.length === 0) throw new RangeError("median of empty array")
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}
`
  }
}

const retries: Task = {
  id: "multi-file-retries",
  category: "multi-file",
  prompt:
    "Add a `retries` setting. In `types.ts` add `retries: number` to `Config`. In `config.ts`, `parseConfig` must read `retries` from the input object, default to 2 when it is missing, and throw a RangeError unless it is an integer from 0 to 5. In `client.ts`, `describeClient` must append `, retries=<n>` to its current output. Keep every existing behavior.",
  files: {
    "types.ts": `export interface Config {
  readonly host: string
  readonly timeoutMs: number
}
`,
    "config.ts": `import type { Config } from "./types.ts"

export function parseConfig(input: Record<string, unknown>): Config {
  const host = typeof input.host === "string" && input.host !== "" ? input.host : "127.0.0.1"
  const timeoutMs = input.timeoutMs === undefined ? 30_000 : input.timeoutMs
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive integer")
  }
  return { host, timeoutMs }
}
`,
    "client.ts": `import type { Config } from "./types.ts"

export function describeClient(config: Config): string {
  return \`client host=\${config.host}, timeout=\${config.timeoutMs}ms\`
}
`
  },
  cases: [
    {
      name: "default retries",
      visible: true,
      body: `return eq((await load("config.ts")).parseConfig({}), { host: "127.0.0.1", timeoutMs: 30000, retries: 2 })`
    },
    {
      name: "describe includes retries",
      visible: true,
      body: `return eq((await load("client.ts")).describeClient({ host: "h", timeoutMs: 5, retries: 0 }), "client host=h, timeout=5ms, retries=0")`
    },
    {
      name: "explicit zero",
      visible: false,
      body: `return eq((await load("config.ts")).parseConfig({ retries: 0 }).retries, 0)`
    },
    {
      name: "explicit five",
      visible: false,
      body: `return eq((await load("config.ts")).parseConfig({ retries: 5 }).retries, 5)`
    },
    {
      name: "rejects six",
      visible: false,
      body: `const m = await load("config.ts"); return throws(() => m.parseConfig({ retries: 6 }), "RangeError")`
    },
    {
      name: "rejects fraction",
      visible: false,
      body: `const m = await load("config.ts"); return throws(() => m.parseConfig({ retries: 1.5 }), "RangeError")`
    },
    {
      name: "rejects string",
      visible: false,
      body: `const m = await load("config.ts"); return throws(() => m.parseConfig({ retries: "3" }), "RangeError")`
    },
    {
      name: "timeout validation kept",
      visible: false,
      body: `const m = await load("config.ts"); return throws(() => m.parseConfig({ timeoutMs: 0 }), "RangeError")`
    },
    {
      name: "full round trip",
      visible: false,
      body: `const c = (await load("config.ts")).parseConfig({ host: "db", timeoutMs: 10, retries: 4 }); return eq((await load("client.ts")).describeClient(c), "client host=db, timeout=10ms, retries=4")`
    },
    {
      name: "type declares retries",
      visible: false,
      body: `const src = await Bun.file("types.ts").text(); return /retries\\??\\s*:\\s*number/.test(src) ? true : "Config in types.ts has no retries: number"`
    }
  ],
  solution: {
    "types.ts": `export interface Config {
  readonly host: string
  readonly timeoutMs: number
  readonly retries: number
}
`,
    "config.ts": `import type { Config } from "./types.ts"

export function parseConfig(input: Record<string, unknown>): Config {
  const host = typeof input.host === "string" && input.host !== "" ? input.host : "127.0.0.1"
  const timeoutMs = input.timeoutMs === undefined ? 30_000 : input.timeoutMs
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive integer")
  }
  const retries = input.retries === undefined ? 2 : input.retries
  if (typeof retries !== "number" || !Number.isInteger(retries) || retries < 0 || retries > 5) {
    throw new RangeError("retries must be an integer from 0 to 5")
  }
  return { host, timeoutMs, retries }
}
`,
    "client.ts": `import type { Config } from "./types.ts"

export function describeClient(config: Config): string {
  return \`client host=\${config.host}, timeout=\${config.timeoutMs}ms, retries=\${config.retries}\`
}
`
  }
}

const duration: Task = {
  id: "debug-schedule",
  category: "debugging",
  prompt:
    "The tests for `nextRun` in `schedule.ts` fail. Use run_tests to see the failures, find the root cause and fix it where it is. Do not special-case test inputs.",
  files: {
    "duration.ts": `const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 360_000 }

/** Parses compact durations such as "90s", "15m" or "1h30m" into milliseconds. */
export function parseDuration(text: string): number {
  const re = /(\\d+)([smh])/gy
  let total = 0
  let end = 0
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    total += Number(match[1]) * UNITS[match[2]!]!
    end = re.lastIndex
  }
  if (text === "" || end !== text.length) throw new SyntaxError(\`invalid duration: \${text}\`)
  return total
}
`,
    "schedule.ts": `import { parseDuration } from "./duration.ts"

/** Returns the first run strictly after now, as an ISO timestamp. */
export function nextRun(startIso: string, every: string, nowIso: string): string {
  const start = Date.parse(startIso)
  const now = Date.parse(nowIso)
  const step = parseDuration(every)
  if (now < start) return new Date(start).toISOString()
  const elapsed = Math.floor((now - start) / step) + 1
  return new Date(start + elapsed * step).toISOString()
}
`
  },
  cases: [
    {
      name: "nextRun every 1h30m",
      visible: true,
      body: `return eq((await load("schedule.ts")).nextRun("2026-01-01T00:00:00.000Z", "1h30m", "2026-01-01T02:00:00.000Z"), "2026-01-01T03:00:00.000Z")`
    },
    {
      name: "nextRun every 2h",
      visible: true,
      body: `return eq((await load("schedule.ts")).nextRun("2026-01-01T00:00:00.000Z", "2h", "2026-01-01T00:00:00.000Z"), "2026-01-01T02:00:00.000Z")`
    },
    {
      name: "hours parse",
      visible: false,
      body: `return eq((await load("duration.ts")).parseDuration("3h"), 10800000)`
    },
    {
      name: "minutes parse",
      visible: false,
      body: `return eq((await load("duration.ts")).parseDuration("15m"), 900000)`
    },
    {
      name: "compound parse",
      visible: false,
      body: `return eq((await load("duration.ts")).parseDuration("1h2m3s"), 3723000)`
    },
    {
      name: "rejects junk",
      visible: false,
      body: `const m = await load("duration.ts"); return throws(() => m.parseDuration("10x"), "SyntaxError")`
    },
    {
      name: "rejects empty",
      visible: false,
      body: `const m = await load("duration.ts"); return throws(() => m.parseDuration(""), "SyntaxError")`
    },
    {
      name: "before start",
      visible: false,
      body: `return eq((await load("schedule.ts")).nextRun("2026-01-02T00:00:00.000Z", "1h", "2026-01-01T00:00:00.000Z"), "2026-01-02T00:00:00.000Z")`
    },
    {
      name: "seconds schedule",
      visible: false,
      body: `return eq((await load("schedule.ts")).nextRun("2026-01-01T00:00:00.000Z", "90s", "2026-01-01T00:02:00.000Z"), "2026-01-01T00:03:00.000Z")`
    }
  ],
  solution: {
    "duration.ts": `const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 }

/** Parses compact durations such as "90s", "15m" or "1h30m" into milliseconds. */
export function parseDuration(text: string): number {
  const re = /(\\d+)([smh])/gy
  let total = 0
  let end = 0
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    total += Number(match[1]) * UNITS[match[2]!]!
    end = re.lastIndex
  }
  if (text === "" || end !== text.length) throw new SyntaxError(\`invalid duration: \${text}\`)
  return total
}
`
  }
}

export const TASKS: ReadonlyArray<Task> = [stats, retries, duration]
