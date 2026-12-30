# API guide

The gateway listens on `http://127.0.0.1:2273` by default. Create a key with `local-base keys create` and send it as `Authorization: Bearer <key>`. Every request that runs a model must name one, using an id from `GET /v1/models`.

To set up a particular tool, see [connect an app](connect.md). For every field and answer, see the [API reference](api-reference.md), or `GET /openapi.json` on a running gateway, which needs no key.

## Routes

| Route | Purpose | Permission |
| --- | --- | --- |
| `GET /v1/models`, `GET /v1/models/{id}` | List models, or read one | `models:read` |
| `POST /v1/chat/completions` | Chat, with streaming, tools and structured output | `inference:chat` |
| `POST /v1/responses` | The Responses API, without stored state | `inference:chat` |
| `POST /v1/embeddings` | Embeddings | `inference:embeddings` |
| `POST /v1/decisions`, `POST /v1/systemone` | [Decisions](#decisions) | `inference:decision` |
| `POST /v1/audio/transcriptions`, `POST /v1/audio/translations` | Speech to text | `inference:transcription` |
| `POST /v1/audio/speech` | Text to speech | `inference:speech` |
| `POST /v1/images/generations`, `POST /v1/images/edits` | Images | `inference:image` |
| `POST /v1/videos`, `GET` and `DELETE /v1/videos/{id}`, `/content`, `/cancel` | Video jobs | `inference:video` |
| `GET /health`, `GET /health/ready` | Is it running, and can it take a request | none |
| `GET /metrics` | Prometheus metrics | `system:read` |

`/_localbase/` routes manage models, keys, access, voices and usage. They aren't part of the [stable API](versioning.md). See the [reference](api-reference.md) and the [host and admission API](host-api.md).

## Errors

Errors use the OpenAI form: `{"error": {"message", "type", "param", "code"}}`.

| Status | Meaning |
| --- | --- |
| 400 | The request is wrong. `validation_failed` lists what to fix |
| 401 | The key is missing, expired, revoked or unknown |
| 403 `insufficient_permissions` | The key lacks the permission |
| 404 `model_not_found`, `route_disabled` | No such model, or a route LocalBase doesn't serve |
| 409 `model_install_consent_required` | The model isn't installed |
| 422 `model_too_large` | The model can never fit on this computer. [Don't retry](model-refusals.md) |
| 429 `inference_queue_full`, `inference_queue_timeout` | Too many requests are waiting. Retry after `Retry-After` |
| 503 `insufficient_memory` | Not enough memory is free now. Retry after `Retry-After` |

A request body can be up to 25 MiB.

## Models

Each entry in `/v1/models` says what the model can do and what limits apply here:

- `context_length` is the limit for one request. `context_budget` explains it: the ceiling you set, the recommended maximum, and the reason for every reduction.
- `capabilities` lists what the model supports and how that is known: `declared` (the catalog), `detected` (its files) or `runtime` (the running engine, or a [try on this computer](tools.md#which-models-use-tools)).
- `memory` is what it needs and whether it fits. It is optional: if a read behind it fails, the list still answers, with an `X-Localbase-Warning` header.

`local-base models show <id>` prints the same for one model.

## Chat

- Without `max_tokens` or `max_completion_tokens`, a reply stops at 4096 tokens. `LOCALBASE_DEFAULT_MAX_TOKENS` changes that. The Chat page sends its own limit.
- Tools work only on models with the `tool-calling` capability. The schemas of a request's tools can be 256 KiB together, each 64 levels deep with 500 properties in one object. The error names the limit and the tool.
- **A message carries its own media.** `image_url.url` must be a `data:` URL, and audio and files must hold base64, an id or a `data:` URL. A web address answers 400 `remote_media_not_allowed`, even in an earlier message.

### llama.cpp's own options

Fields that OpenAI doesn't have go on to the engine, so sampling options such as `top_k`, `min_p`, `repeat_penalty` and `dry_multiplier` work, and so does `chat_template_kwargs`. A few are different, because everyone here shares the engine:

| Field | What happens |
| --- | --- |
| `n_predict` | The same as `max_tokens`: it must be more than 0, so `-1` for no limit is refused. It wins when both are sent |
| `json_schema` | Passed on when it is an object of at most 256 KiB, 64 levels and 500 properties in one object. The strict rules of `response_format` don't apply |
| `grammar` | Refused when it is over 64 KiB or its groups are more than 64 deep |
| `lora` | Refused. Whoever runs LocalBase chooses the adapters |
| `id_slot`, `cache_prompt`, `n_cache_reuse`, `backend_sampling` | Left out. They don't change an answer |

### Structured output

Chat and Responses accept `json_schema` formats in OpenAI's strict form. The root must be an object, every property must be required, and `additionalProperties` must be `false`.

- **Supported:** primitive and nullable types, objects, arrays with bounds, string maximum lengths, integer bounds, `enum`, `const`, `anyOf`, and references to `#/$defs/<name>` or `#/definitions/<name>`.
- **Refused:** minimum string lengths, formats, remote references, and other keywords the runtime would ignore.
- **Limits:** 10 levels deep, 5,000 properties in all, 1,000 in one object, 1,000 references, 256 KiB.

A reply that isn't streamed is checked against the schema. One that doesn't match answers 502 `structured_output_validation_failed`. Check streamed output yourself.

### Responses

Responses is stateless. Send the full history each time and set `store: false`. It takes text, JSON Schema output and function tools that your code runs. Stored conversations, `previous_response_id`, hosted tools and images aren't supported.

## Decisions

A decision model answers questions about a state instead of writing text. Install one with `local-base models install clef-flash-q4_k_m`.

```bash
curl http://127.0.0.1:2273/v1/systemone \
  -H "Authorization: Bearer $LOCALBASE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "clef-flash-q4_k_m",
    "state": { "invoice": "INV-104", "due": "2026-09-01", "paid": false },
    "questions": {
      "status": {
        "type": "choice",
        "instructions": "What is the invoice status?",
        "criteria": { "overdue": "Past the due date and unpaid", "paid": null, "open": null }
      },
      "urgency": { "type": "score", "criteria": ["low", "medium", "high"] },
      "escalate": { "type": "noul", "instructions": "Should a human follow up?" }
    }
  }'
```

- `state` is required, and can be a string, an object, an array or `null`.
- `files` and `images` are optional lists of `data:` URLs, for models that take them.
- A `choice` has 2 to 255 options, each with a description or `null`. It answers `choice`, `probabilities` and `confidence`.
- A `score` has 2 to 10 levels, lowest first. It answers `score`, `legend`, `probabilities` and `confidence`.
- A `noul` is a yes/no question, with optional `{"true": "…", "false": "…"}` descriptions. It answers the probability of yes.

`POST /v1/decisions` answers the same questions in the form the [Vercel AI SDK](ai-sdk.md#decision-example) uses. A decision model refuses chat and embeddings, and other models refuse decisions.

## Transcription

**Without `language`, audio is treated as English,** even by a multilingual model, so other languages come back as confident, wrong English. Send `language=auto` to detect it, or a code such as `es`. With `response_format=verbose_json`, `detected_language` says what the model heard. It is there only with `language=auto`.

**A recording with no speech is not an error.** The text is empty, and so are `srt`, `vtt` and `segments`. LocalBase finds the speech first, so silence and steady noise, such as a fan, leave no words. It can miss very quiet speech, whispered words, above all short ones, and singing. Music, a buzz or a short sound such as an alert can still leave a stray word, more often with the larger models. Times are always those of your recording.

**`prompt` helps with spelling.** Send names and unusual words, not sentences: `Siobhan, Qwen, LocalBase.` The model reads about the last 224 tokens. If it repeats them, or they spoil the transcript, LocalBase transcribes again without them.

**Word times** come with `response_format=verbose_json` and `timestamp_granularities[]=word`. That request skips finding the speech, so silence can bring made-up words, and `prompt` is ignored.

## Speech

- `voice` is `default`, another voice the model lists, or the id of a [custom voice](#custom-voices).
- **The default format is WAV,** not MP3. `wav` and `pcm` are the only choices. PCM is 24 kHz, mono, 16-bit.
- `stream_format` can be `audio` or `sse`. `speed` must be 1.
- `input` can be up to 256 characters. Audio stops at 20.48 seconds. If it was cut, the response has the header `X-Localbase-Audio-Truncated: true`. Split long text into parts.

### Custom voices

A custom voice is a recording of 3 to 30 seconds that the Qwen3 TTS model imitates. Nothing is trained.

```bash
local-base voices add narrator.wav --name Narrator --consent
local-base voices list
```

`--consent` states that the voice is yours, or that its speaker allowed it to be cloned. The recording must be a WAV file of at most 12 MiB. The web interface converts other formats. You can keep up to 32. Over the API, use `/_localbase/voices` with `models:manage`:

```bash
curl http://127.0.0.1:2273/_localbase/voices -H "Authorization: Bearer $ADMIN_KEY" \
  -F name=Narrator -F consent=true -F audio=@narrator.wav
```

Then send the voice's id, such as `voice-0123456789ab`, as `voice`.

**A custom voice is visible to everyone with a key.** Anyone with `models:read` can list them, anyone with `inference:speech` can speak in them, and anyone with `models:manage` can play back, rename or delete them.

## Images

- **Without a `seed`, the same prompt gives the same image.** Send your own seed for variety. With `n` above 1, the images use `seed`, `seed + 1` and so on.
- **Sizes depend on the model.** The entry of a catalog model in `GET /_localbase/models` lists them under `catalog.capabilities.sizes`. That list leaves out imported picture models. For every model, any other size gets a 400 that names the ones it takes. Stable Diffusion 1.5 models, such as DreamShaper 8 LCM, go up to `512x768` and `768x512`. LocalBase tells them by their file, also for models you import. The rest also make `768x1024`, `1024x768` and `1024x1024`.
- Each item in `data` carries the `seed` it was made with, when it can be known.
- `POST /v1/images/edits` takes a form with `prompt`, one to four `image` or `image[]` files, an optional `mask`, and `n`, `size`, `strength`, `response_format` and `output_format`. Without a `size`, the edit has the size of the first picture, scaled down to the model's largest.
- Inputs must be PNG or JPEG, at most 2048 pixels on a side, 4.2 megapixels and 8 MiB each, and 20 MiB in all. WebP isn't accepted.

## Video

`POST /v1/videos` starts a job. Read it until it finishes, then download `/content`. For a model that takes a first frame, send `input_reference` as a PNG file or a `data:image/png;base64,…` URL that matches the model's size. **Without a `seed`, the same prompt gives the same video.** Send your own, from 0 to 2147483647, for variety. Video is experimental. See [video support](video-qualification.md).

## API keys

```bash
local-base keys create --name chat-client --scopes inference:chat,models:read
local-base keys list
local-base keys scopes key_ID --scopes inference:chat,inference:embeddings,models:read
local-base keys rotate key_ID
local-base keys revoke key_ID
```

A secret is shown once. Without `--scopes`, a key can run every type of model and list models. `keys scopes` replaces the whole list. Changes apply to the next request. The permissions are:

```text
inference:chat, inference:embeddings, inference:decision, inference:image,
inference:video, inference:speech, inference:transcription, models:read,
models:manage, web:search, tools:manage, keys:read, keys:manage, access:read,
access:manage, sessions:read, sessions:revoke, system:read, system:manage
```

`models:manage` covers model settings, the computer's name and the Hugging Face token. `system:manage` covers the search service, and `web:search` using it. `tools:manage` lets its holder add [tool servers](tools.md) of their own and call them, through [`/_localbase/tools`](api-reference.md). The tools a key adds are that key's alone, and go when it is revoked. A key can't be used from a web page: see [connect an app](connect.md#what-wont-work).

## Scripting the CLI

Add `--json` to any command. It prints one document and never asks questions:

```json
{ "ok": true, "data": {} }
```

```json
{ "ok": false, "error": { "code": "invalid_input", "message": "..." } }
```

The exit code is 0 for success, 1 for a failure and 2 for bad input. Progress and warnings go to stderr. Commands that delete need `--yes`. `serve --json` and `logs --follow --json` print one JSON object on each line instead.

If `doctor` can't read the database, it still reports the rest with `ok: true`, sets `data.databaseProblem` and exits 1, so check the exit code too.
