<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Local coding-agent benchmark

`bench/agents.ts` measures whether a local model can complete small coding tasks through tool calls. It uses the AI SDK's `generateText` against an OpenAI-compatible endpoint. Hidden checks run in an OS sandbox after the agent finishes. The benchmark is opt-in: `bun test` never contacts a model.

## Run it

From `effect/`, first confirm that the sandbox and checkers work. No model is required.

```sh
bun bench/agents.ts --self-check   # every starting workspace fails, every reference solution passes
bun bench/agents.ts --list
```

Then point it at a tool-capable chat model on loopback. The key is read from an environment variable, never from a flag.

```sh
export LOCALBASE_API_KEY=...        # omit for endpoints without authentication
bun bench/agents.ts \
  --base-url http://127.0.0.1:2273/v1 \
  --model qwen3.5-9b-q4_k_m \
  --repeat 3 --out agents-report.json
```

For Qwen models with thinking enabled by default, add `--extra-body '{"chat_template_kwargs":{"enable_thinking":false}}'`. Pass `--api responses` to use the stateless Responses API with `store: false` instead of Chat Completions. Progress goes to stderr. The JSON report goes to stdout and, if requested, to a new file at `--out`. Choose a fresh filename for each run.

| Option                              | Default                                      | Meaning                                                               |
| ----------------------------------- | -------------------------------------------- | --------------------------------------------------------------------- |
| `--base-url`, `--model`             | `LOCALBASE_BASE_URL`, `LOCALBASE_CHAT_MODEL` | Required. URLs with credentials or query strings are rejected.        |
| `--api`                             | `chat`                                       | `chat` (`/chat/completions`) or `responses` (`/responses`).           |
| `--api-key-env`                     | `LOCALBASE_API_KEY`                          | Variable holding the key.                                             |
| `--tasks`                           | all                                          | Comma-separated task IDs or categories.                               |
| `--repeat`                          | 1                                            | Runs every task this many times, in a fixed order.                    |
| `--max-steps`                       | 12                                           | Model calls per task.                                                 |
| `--max-output-tokens`               | 2048                                         | Per model call.                                                       |
| `--temperature`, `--seed`           | 0, 1                                         | Sent with every request.                                              |
| `--task-timeout`, `--check-timeout` | 300 s, 20 s                                  | Wall-clock limits for the agent loop and for each sandboxed check.    |
| `--allow-non-loopback`              | off                                          | Required for any host other than `localhost`, `127.0.0.0/8` or `::1`. |

Retries are disabled. The exit code is 0 after a completed run regardless of outcomes, 1 if the self-check fails, and 2 for usage errors or a missing sandbox.

## Tasks

| ID                   | Category   | What is checked                                                                                                                                               |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repair-median`      | repair     | Numeric sort, even-length average, no input mutation, frozen input, `RangeError` when empty. Seven checks.                                                    |
| `multi-file-retries` | multi-file | A new `retries` field across `types.ts`, `config.ts` and `client.ts`: default, bounds, type validation, existing behavior. Ten checks.                        |
| `debug-schedule`     | debugging  | `nextRun` tests fail because of a wrong unit constant in `duration.ts`. Patching `schedule.ts` passes the visible tests and fails hidden checks. Nine checks. |

The agent has `list_files`, `read_file`, `write_file`, `edit_file` (exactly one match) and `run_tests`. `run_tests` runs only the visible cases. Hidden cases run once at the end. Files live in memory. Paths must be relative `.ts`, `.json` or `.md` files and cannot address the checker. Files are limited to 64 KiB and 32 per workspace, and tool output is truncated at 8 KiB.

The agent ends with `RESULT: PASS` or `RESULT: FAIL`. Outcomes:

- `pass`: claimed success and passed every hidden check.
- `false_success`: claimed success but failed a check, or the checker crashed, timed out or was tampered with.
- `fail`: no success claim, no model error, and at least one failed check.
- `unclaimed_pass`: passed every check without claiming success.
- `error`: the model call failed or timed out without a success claim. `error.kind` is `http`, `timeout` or `model`.

The summary reports outcome counts, the pass rate, the false-success rate among success claims, check totals and the median task time.

## Report

Each result records the outcome, claim, passed and total checks, the names and details of failed checks, changed files, steps, whether the step limit was reached, tool-call counts, tool errors, redundant writes, `run_tests` calls, token usage, the final message and timings. `totalMs` covers the whole task. `modelMs` is the sum of HTTP request times. `toolMs` includes sandboxed test runs. `checkMs` is time spent in the sandbox. `http` lists each request's duration and status. The report records the endpoint origin and path, model, settings, Bun version, platform and sandbox type. It also records whether a key was present, but never the key itself. Key values and bearer tokens are redacted from error messages and model text.

`suspicious` lists changed files that touch process internals, Bun I/O, globals or the checker. It is a heuristic for manual review. It does not change the outcome.

## Isolation

Model-written code runs only inside the checker, and only in a sandbox. There is no fallback. On macOS the benchmark uses `sandbox-exec` with a profile that denies network access, process execution other than Bun, reads under `/Users` and `/Volumes`, and writes outside a fresh temporary directory. On Linux it uses `bwrap` with all namespaces unshared, a read-only system and a single writable directory. The Linux path has not been tested. Every check gets a cleared environment, a new copy of the workspace, a wall-clock limit that kills the process, and stdout and stderr capped at 64 KiB. The directory is removed afterwards. The macOS sandbox does not limit memory.

The checker captures builtins before importing workspace code and only accepts a result line tagged with a per-run nonce. It removes the nonce from the environment before any import. Code that exits early, loops, or prints forged results counts as failing. In-process tampering is still possible in principle, which is why `suspicious` is reported.

## Repeatability and limits

The tasks, prompts, tool outputs, order and limits are fixed. Determinism still depends on the server honoring `temperature` and `seed`. Batching, prompt caching and other concurrent load change timings and sometimes outputs. Use `--repeat` and compare outcome distributions rather than single runs. Keep `--task-timeout` above the gateway's queue deadline if the model shares an inference slot. The tasks are small and exercise tool use, repair, a three-file change and diagnosis from failing tests. They do not exercise shells, large repositories or long contexts.

## Verify the harness

```sh
bun test test/bench/agents.test.ts
bun run typecheck
```

The tests replace the model with a scripted loopback server. They cover a correct run, false success with no edits and with only the visible tests passing, an admitted failure, multi-file edits, a symptom patch in the debugging task, path escapes and a forged checker result, non-terminating code, the step limit, HTTP errors with key redaction, `--extra-body`, the Responses API path and repeats. They also confirm that the macOS sandbox blocks home reads, network access, process execution and writes outside its directory. Sandbox tests are skipped on hosts without one.
