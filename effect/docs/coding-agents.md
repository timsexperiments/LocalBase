<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Coding agents with local models

Start with `local-base connect opencode` and a model that supports tools. Use the generated `@ai-sdk/openai-compatible` provider with the gateway's `/v1` base URL. Keep the API key in the environment. Check that the model's context limit in OpenCode matches the effective context reported by `GET /v1/models`.

For the Qwen models tested here, ask for the low-latency preset for short edits:

```sh
local-base connect opencode --preset low-latency
```

It adds this to the model entry under `provider.localbase.models`. Without `--preset` the snippet is unchanged.

```json
{
  "options": {
    "chat_template_kwargs": { "enable_thinking": false }
  }
}
```

This setting depends on the model's chat template. A template that does not read `enable_thinking` ignores it, so the preset does nothing there. It also affects background requests such as title generation. With one inference slot, a long title request can block the actual coding task. In one default 9B run, title generation used 3,792 output tokens in about 94 seconds. The first coding request hit the 60-second queue deadline. With thinking disabled the title took five tokens. The 9B model also retried a malformed absolute path several times. Explicitly requesting the literal relative path helped.

## Presets and context

`local-base connect <client>` prints the default snippets. Two options change them, and both are opt-in.

- `--preset low-latency` asks the chat template not to think first. It applies to opencode and Codex only, and it requires one of those clients. Other clients and the overview reject it, because their generated configuration cannot carry the request. For opencode it adds the request option above. Codex's generated settings already set `model_reasoning_effort = "none"`, which the gateway passes to the template as `enable_thinking: false`. The preset changes nothing in the Codex snippet. `--preset default` is the same as leaving the option out. Under `--json` the envelope has `"preset": "low-latency"` only when it was asked for.
- `--context <tokens>` gives the snippets a smaller context than the model's, for example to keep an agent's requests short on one inference slot. It must be from 2,048 up to the model's context as `connect` reports it: the running gateway's figure, or a plan made without one. When neither is known, `connect` rejects the option instead of guessing. opencode's output limit follows it, as half the context up to 4,096 tokens. Under `--json` the envelope reports `"context": {"tokens": …, "source": "option", "model": …}`.

```sh
local-base connect opencode --preset low-latency --context 16384
```

Neither option changes the gateway. A smaller context in a client only limits what that client sends. Neither preset makes a model tool-capable, and neither has been timed against the other on a fixed benchmark.

## What we checked

We ran OpenCode 2.6.6 in fresh workspaces with read and edit permissions, no shell, and one local inference slot on a 64 GiB Apple Silicon Mac. Both models used Q4_K_M weights. The final prompts specified the relative path `task.ts`. We inspected the edits and ran separate checks the agent could not see.

- **Deduplication** started with a function returning its input unchanged. Keep the last value per string ID in first-seen order. Six cases cover empty and singleton input, interleaved duplicates, prototype names, numeric strings and empty IDs. Rows and arrays were frozen.
- **Slug generation** started with a function that only called `toLowerCase()`. Keep ASCII letters and digits, lowercase letters and collapse other runs into separators without leading or trailing dashes. Eight cases include punctuation, empty input, underscores, digits, emoji, non-ASCII letters and the Kelvin sign. The last case requires `aKb` to become `a-b`. Unicode lowercasing before filtering produces `akb`.

Both `qwen3.5-9b-q4_k_m` and `qwen3.8-27b-q4_k_m` passed all six deduplication checks and seven of eight slug checks after tuning. Both lowercased before filtering. OpenCode retried one HTTP 503 on the 27B slug task. The 9B run used a 32,768-token context. The 27B model initially failed memory admission. A fresh test gateway with an 8,192-token context and a system reserve of 12% with an 8 GiB minimum admitted it. Leave room for other apps when choosing model size.

In a follow-up, we gave 27B its previous slug implementation and the failing assertion in a fresh session. It still missed the Kelvin sign and removed edge trimming, dropping to six of eight checks. Run the entire test suite after a repair.

These are individual smoke tests. Retries, concurrent work, different context limits and warm caches make the timings unsuitable for ranking models. Neither task exercises repository navigation, shell commands, long histories or multi-file changes.

## Other clients

- The [Vercel AI SDK](../AI-SDK.md) completed the 9B deduplication task over stateless Responses with `generateText`, `store: false`, read and write functions and a four-step limit. The result passed all six checks. It issued the same write twice before stopping. Make writes idempotent and bound the number of steps.

## Codex CLI preview

Use the Effect gateway with a tool-capable text model. Set `LOCALBASE_API_KEY` to a scoped chat key in your shell. From a disposable project, try a separate Codex home so the generated configuration cannot replace your regular provider settings.

```sh
(
  export CODEX_HOME="$(mktemp -d)" || exit 1
  local-base connect codex > "$CODEX_HOME/config.toml" || exit 1
  codex exec --ephemeral --no-subagents --sandbox workspace-write \
    'Read task.ts, fix the addition bug, and read back the changed file.'
)
```

The temporary directory remains available for inspection until you remove it. For regular use, save the configuration in a dedicated directory and set `CODEX_HOME` to that directory when launching Codex. Regenerate the configuration when changing models or context limits. The key stays in the environment. Keep tool approval and sandbox restrictions in place.

We tested Codex CLI 0.179.0 with `qwen3.5-9b-q4_k_m` and a 16,384-token context on macOS. The CLI warned about fallback model metadata. Its initial request used roughly 7,000 prompt tokens. The generated configuration disables web search and requests no extended reasoning. The gateway translates function namespaces and text results, combines leading developer instructions and discards cache keys and client metadata. It does not return encrypted reasoning. Hosted tools, image input, stored responses and server-side conversation history remain unsupported.

The first addition repair claimed success after an invalid patch left the file unchanged. Asking for a shell edit with `sed` and a read-back produced a fix that passed four checks. On the deduplication task the model passed a number to the Map constructor. After receiving the resulting TypeError in a fresh session, it fixed the code and passed all six checks. The initial tests used a loopback gateway with authentication disabled. We repeated the addition task with a scoped key from `local-base connect codex --create-key` and the generated TOML. The gateway rejected unauthenticated model discovery and the authenticated edit passed all four checks. Independently verify edits and run tests before accepting them.
