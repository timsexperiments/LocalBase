<!--
SPDX-FileCopyrightText: TimsExperiments
SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Use LocalBase with the Vercel AI SDK

Run `local-base connect ai-sdk` to print a server-side example using this installation's address and selected chat model. Use a model from `GET /v1/models`. Keep the API key on the server. A default Connect key grants chat and model discovery. Use `local-base keys scopes` to select the minimum permissions needed for additional tasks.

```sh
bun add ai@7 @ai-sdk/openai@4 zod@4
```

```ts
import { createOpenAI } from "@ai-sdk/openai"
import { generateText } from "ai"

const options = {
  baseURL: process.env.LOCALBASE_BASE_URL ?? "http://127.0.0.1:2273/v1",
  apiKey: process.env.LOCALBASE_API_KEY!
}
const local = createOpenAI(options)
const reply = await generateText({
  model: local(process.env.LOCALBASE_CHAT_MODEL!),
  prompt: "Summarize the purpose of a readiness probe.",
  providerOptions: { openai: { store: false } }
})
console.log(reply.text)
```

## Choose the contract by task

All paths below are relative to the gateway's `/v1` base URL. The [AI SDK OpenAI provider](https://ai-sdk.dev/providers/ai-sdk-providers/openai) and OpenAI JavaScript client use the same server address.

| Task                        | Client call                                                                         | Path                                   | Permission                                  |
| --------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------- |
| Model discovery             | OpenAI client `models.list()`, `models.retrieve(id)`                                | `/models`, `/models/{id}`              | `models:read` plus permission for the model |
| Stateless text, tools, JSON | `generateText` or `streamText` with `local(id)`                                     | `/responses`                           | `inference:chat`                            |
| Chat Completions            | `local.chat(id)` or the OpenAI-compatible provider                                  | `/chat/completions`                    | `inference:chat`                            |
| Embeddings                  | `embed` or `embedMany` with `local.embedding(id)`                                   | `/embeddings`                          | `inference:embeddings`                      |
| Decisions                   | `experimental_decide` with `local.decisionModel(id)`                                | `/decisions`                           | `inference:decision`                        |
| Jev decisions               | JSON with `model`, `state`, keyed `questions`                                       | `/systemone`                           | `inference:decision`                        |
| Images and edits            | `generateImage` with `local.image(id)` and a text or image prompt                   | `/images/generations`, `/images/edits` | `inference:image`                           |
| Speech                      | `generateSpeech` with `local.speech(id)`, `voice: "default"`, `outputFormat: "wav"` | `/audio/speech`                        | `inference:speech`                          |
| Transcription               | `transcribe` with `local.transcription(id)` and audio bytes                         | `/audio/transcriptions`                | `inference:transcription`                   |
| Audio translation           | OpenAI client `audio.translations.create({ model, file })`                          | `/audio/translations`                  | `inference:transcription`                   |
| Video                       | `experimental_generateVideo` with the adapter below                                 | `/videos` and job subroutes            | `models:read`, `inference:video`            |

Send full message history for Responses. Set `store: false` for tool loops so clients send actual items. The gateway supports function tools, text results and the same JSON Schema subset as Chat Completions. Clients execute functions. Stored responses, hosted tools and multimodal Responses input are unsupported. Streaming clients should validate the final structured output. Embeddings accept float arrays and little-endian float32 base64. Use explicit model IDs, supported image sizes and the model's available voices. Speech supports WAV and PCM.

## Decision example

```ts
import { experimental_decide as decide } from "ai"

const { answers } = await decide({
  model: local.decisionModel(process.env.LOCALBASE_DECISION_MODEL!),
  state: "The customer wants to change their billing address.",
  questions: {
    billing: { type: "boolean", instructions: "Does this concern billing?" },
    queue: { type: "choice", criteria: { accounts: "Account changes", support: "Technical issues" } },
    urgency: { type: "score", criteria: ["Routine", "Time sensitive", "Immediate"] }
  }
})
console.log(answers)
```

The adapter accepts one user message with text, JSON, or inline images supported by the model. Use unique string choices and 2–10 score levels. Scores are the probability-weighted mean of zero-based level indices. The existing [Jev/SystemOne contract](https://github.com/jev-ai/system-one-jev) retains keyed answers and `noul` yes probabilities. Use a local decision model ID on both endpoints.

## Video example

Copy [video.ts](../src/sdk/video.ts) into your server project and install `@ai-sdk/provider@4`. The adapter discovers the fixed profile, starts a job, polls for completion and downloads the MP4. It attempts cancellation on timeout or interruption. It supports text prompts, a `seed` and inline PNG conditioning for compatible models. Speech-driven video uses the native job API. This adapter is specific to LocalBase jobs.

```ts
import { experimental_generateVideo as generateVideo } from "ai"
import { localBaseVideo } from "./video.ts"

const { video } = await generateVideo({
  model: localBaseVideo(process.env.LOCALBASE_VIDEO_MODEL!, options),
  prompt: "A red fox walking through snow",
  maxRetries: 0
})
console.log(video.mediaType, video.uint8Array.length)
```

## Verify interoperability

From `effect/` run `bun install --frozen-lockfile` and `bun run test:sdk`. The tests use real clients and isolated gateways with simulated model backends. Video integration tests run on supported hosts. These checks cover wire compatibility, permissions and client parsing. Model quality and accelerator behavior need separate hardware tests.
