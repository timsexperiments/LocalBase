# API reference

<!-- Generated from assets/openapi.json. Do not edit this page: change the document, then run `bun scripts/openapi-docs.ts`. -->

`/v1` is the stable API. `/_localbase` is for administering one installation, and can change between releases. Errors use the OpenAI envelope; branch on `error.code`. A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with an API key, and the gateway sends no CORS headers, so a key cannot be used from a web page.

A running gateway serves this API's description at `GET /openapi.json`, and this page is generated from it.

For how to use it, see the [API overview](api.md).

## Inference

The OpenAI-compatible API, plus decisions.

### `POST /v1/audio/speech`

Text to speech.

**Needs:** `inference:speech`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `input` | string | yes |  |
| `model` | string | yes |  |
| `response_format` | `wav`, `pcm` |  | Defaults to `wav`, unlike OpenAI. |
| `speed` | `1` |  | Only 1 is accepted. |
| `stream_format` | `audio`, `sse` |  |  |
| `voice` | string | yes | `default`, `harbor`, `willow`, or a custom voice id (`voice-` and 12 hex). |

**Responses:**

- `200`: Audio. A long text can be cut at the runtime's limit, and then `X-Localbase-Audio-Truncated: true` says so.
- `400`: The request is invalid: `validation_failed` and more specific codes, or `voice_not_supported` when this model can't use that voice.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/audio/transcriptions`

Speech to text.

**Needs:** `inference:transcription`.

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `file` | string | yes | The audio. |
| `include[]` | list of string |  |  |
| `language` | string |  | With none, audio is treated as English, even on a multilingual model. Send `auto` to detect, or a code such as `es`. |
| `model` | string |  |  |
| `prompt` | string |  | Names and unusual words to spell right. Ignored with word times, or when the runtime can't detect speech. |
| `response_format` | `json`, `text`, `srt`, `verbose_json`, `vtt` |  |  |
| `temperature` | number |  |  |
| `timestamp_granularities[]` | list of `word`, `segment` |  |  |

**Responses:**

- `200`: The transcript, in the format asked for.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/audio/translations`

Speech to English text.

**Needs:** `inference:transcription`.

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `file` | string | yes | The audio. |
| `include[]` | list of string |  |  |
| `language` | string |  | With none, audio is treated as English, even on a multilingual model. Send `auto` to detect, or a code such as `es`. |
| `model` | string |  |  |
| `prompt` | string |  | Names and unusual words to spell right. Ignored with word times, or when the runtime can't detect speech. |
| `response_format` | `json`, `text`, `srt`, `verbose_json`, `vtt` |  |  |
| `temperature` | number |  |  |
| `timestamp_granularities[]` | list of `word`, `segment` |  |  |

**Responses:**

- `200`: The transcript, in the format asked for.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/chat/completions`

Chat, streaming, tools and structured output.

A content part carries its content: one that names an address answers 400 `remote_media_not_allowed`, with `param` naming the first such field.

**Needs:** `inference:chat`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `frequency_penalty` | number |  |  |
| `grammar` | string or null |  | A GBNF grammar for llama.cpp: at most 64 KiB, with groups at most 64 deep. |
| `json_schema` | object or null |  | A schema for llama.cpp, without the strict rules of `response_format`: at most 256 KiB, 64 levels and 500 properties in one object. |
| `logit_bias` | object or null |  |  |
| `max_completion_tokens` | number |  |  |
| `max_tokens` | number |  | Defaults to 4096 when neither limit is sent, capped at the context available. |
| `messages` | list of ChatMessage | yes |  |
| `model` | string | yes | A model id from `GET /v1/models`. Required: there is no default for API callers. |
| `n` | number |  |  |
| `n_predict` | number |  | llama.cpp's name for `max_tokens`. It wins when both are sent. |
| `presence_penalty` | number |  |  |
| `response_format` | object or object |  |  |
| `stop` | string or list of string or null |  |  |
| `stream` | boolean |  |  |
| `temperature` | number |  |  |
| `tool_choice` | `none`, `auto`, `required` or object |  |  |
| `tools` | list of object |  | The `parameters` of all tools can be 256 KiB together, each at most 64 levels deep with 500 properties in one object. |
| `top_p` | number |  |  |
| `user` | string |  |  |

**Responses:**

- `200`: A completion, or with `stream: true` server-sent events ending in `data: [DONE]`.
- `400`: The request is invalid: `validation_failed` and more specific codes, `context_length_exceeded` when the input is more than one slot of the model's context can hold, or `remote_media_not_allowed` when a content part names a web address.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `502`: The backend failed or answered something unusable (`upstream_error`), or a finished reply didn't match the requested JSON Schema (`structured_output_validation_failed`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/decisions`

Answer predicate, choice and score questions.

Requires inference:decision. Supply a string or a single user message with text, JSON or inline images. Use string choice values. The Jev format remains available at /v1/systemone.

**Needs:** `inference:decision`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `input` | string or list of object | yes |  |
| `model` | string | yes |  |
| `questions` | list of object | yes |  |

**Responses:**

- `200`: Ordered answers and token usage
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/embeddings`

Embeddings.

**Needs:** `inference:embeddings`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `dimensions` | integer |  | Within what the model supports. |
| `encoding_format` | `float`, `base64` |  |  |
| `input` | string or list of string or list of number or list of list of number | yes | Text, a list of texts, tokens, or lists of tokens. |
| `model` | string | yes |  |
| `user` | string |  |  |

**Responses:**

- `200`: The vectors.
- `400`: The request is invalid: `validation_failed` and more specific codes, or `context_length_exceeded` when the input is more than one slot of the model's context can hold.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/images/edits`

Image to image.

**Needs:** `inference:image`.

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `image` | string |  | A PNG or JPEG, or repeat `image[]` for up to 4. |
| `mask` | string |  |  |
| `model` | string |  |  |
| `n` | number |  |  |
| `prompt` | string | yes |  |
| `response_format` | `url`, `b64_json` |  |  |
| `size` | `256x256`, `512x512`, `512x768`, `768x512`, `768x1024`, `1024x768`, `1024x1024` |  | A model may make fewer: see `sizes` in the model list. With none, the edit has the size of the first picture, scaled down to the model's largest. |

**Responses:**

- `200`: The images.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/images/generations`

Text to image.

**Needs:** `inference:image`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `cfg_scale` | number |  |  |
| `lora_strength` | number |  |  |
| `model` | string |  | Defaults to the active image model. |
| `n` | number |  |  |
| `negative_prompt` | string |  |  |
| `prompt` | string | yes |  |
| `quality` | `standard`, `hd` |  |  |
| `response_format` | `url`, `b64_json` |  |  |
| `seed` | integer |  | Exact. With none, the API uses 42, so the same prompt gives the same image. |
| `size` | `256x256`, `512x512`, `512x768`, `768x512`, `768x1024`, `1024x768`, `1024x1024` |  | A model may make fewer: see `sizes` in the model list. With none, 512x512. |
| `steps` | integer |  |  |
| `style` | `vivid`, `natural` |  |  |
| `user` | string |  |  |

**Responses:**

- `200`: The images.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/responses`

Generate a stateless text response or function call.

Requires inference:chat. Supports text input, function calls and results, and streaming. Supply the complete history. Storage, hosted tools and previous_response_id are unsupported.

**Needs:** `inference:chat`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `client_metadata` | object |  | Discarded before inference. |
| `include` | list of `reasoning.encrypted_content` |  | Accepted for compatibility. No encrypted reasoning is returned. |
| `input` | string or list of object | yes |  |
| `instructions` | string |  |  |
| `max_output_tokens` | integer |  |  |
| `model` | string | yes |  |
| `parallel_tool_calls` | boolean |  |  |
| `prompt_cache_key` | string |  | Accepted and ignored. |
| `reasoning` | object |  |  |
| `store` | `false` |  |  |
| `stream` | boolean |  |  |
| `temperature` | number |  |  |
| `text` | object |  |  |
| `tool_choice` | any |  |  |
| `tools` | list of object |  |  |
| `top_p` | number |  |  |

**Responses:**

- `200`: Response object or named server-sent events
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/systemone`

Structured answers about a state.

A LocalBase route for decision models: classification, scoring and yes/no in one forward pass. Chat models answer 400 `unsupported_model_capability`.

**Needs:** `inference:decision`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `files` | list of string |  | `data:image/…;base64,` or `data:audio/…;base64,` URLs. |
| `images` | list of string |  | The same as files. |
| `model` | string | yes |  |
| `questions` | object | yes | By question id; `instructions` defaults to the id. |
| `state` | string or object or array or null |  | What the questions are about. |

**Responses:**

- `200`: The answers.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: The queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `501`: The model lacks the projector for the files sent.
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /v1/videos`

Start a video job.

Answers 202 with the job. A job that cannot fit fails with `insufficient_memory`, rather than the request being refused.

**Needs:** `inference:video`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `fps` | integer |  |  |
| `frames` | integer |  |  |
| `height` | integer |  |  |
| `input` | object or object or object | yes |  |
| `input_reference` | string |  | PNG base64, only with `input.kind` text. |
| `model` | string | yes |  |
| `negative_prompt` | string |  |  |
| `prompt` | string | yes |  |
| `seed` | integer |  | The same seed and request give the same video. Left out, the model's own seed is used. |
| `width` | integer |  |  |

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `input_reference` | string |  |  |

**Responses:**

- `202`: Accepted.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: A video job is already running (`video_job_busy`), or the queue is full or the wait timed out (`inference_queue_full`, `inference_queue_timeout`).
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /v1/videos/{job_id}`

A job's state.

**Needs:** `inference:video`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `job_id` | path | string | yes | The job's id. |

**Responses:**

- `200`: The job. A failed job's `error.code` is `video_generation_failed`, or says why it couldn't run: `insufficient_memory`, `model_install_consent_required`, `model_hardware_ineligible` or `experimental_model_not_allowed`.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such job (`video_job_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `DELETE /v1/videos/{job_id}`

Delete a finished job and its file.

**Needs:** `inference:video`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `job_id` | path | string | yes | The job's id. |

**Responses:**

- `204`: Deleted.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).

### `POST /v1/videos/{job_id}/cancel`

Cancel a job.

**Needs:** `inference:video`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `job_id` | path | string | yes | The job's id. |

**Responses:**

- `200`: The job, as it now stands.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such job (`video_job_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `GET /v1/videos/{job_id}/content`

A finished job's video.

**Needs:** `inference:video`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `job_id` | path | string | yes | The job's id. |

**Responses:**

- `200`: The video.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such job (`video_job_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

## Models

What can be asked for.

### `GET /v1/models`

List the models this key may use.

**Needs:** `models:read`.

**Responses:**

- `200`: Per kind: the active model and the selected ones, filtered to what this key may invoke. If a read behind the list failed, the list is still given, without the figure that needed it, and the header says so.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `GET /v1/models/{model}`

Read one model.

**Needs:** `models:read`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model` | path | string | yes | A model id from `GET /v1/models`. |

**Responses:**

- `200`: One entry of the list.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

## Health

Liveness, readiness and this document.

### `GET /health`

Liveness.

**Responses:**

- `200`: The process is up.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: The gateway is stopping.

### `HEAD /health`

Liveness, status only.

**Responses:**

- `200`: The process is up.
- `503`: The gateway is stopping.

### `GET /health/ready`

Whether any modality can admit a request.

**Responses:**

- `200`: Some modality admits requests.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Nothing can admit a request now.

### `HEAD /health/ready`

Readiness, status only.

**Responses:**

- `200`: Some modality admits requests.
- `503`: Nothing can admit a request now.

### `GET /openapi.json`

This document.

The same static text on every gateway, except for `info.version`. It holds nothing about this installation.

**Responses:**

- `200`: The OpenAPI document.
- `304`: Unchanged (`If-None-Match`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `HEAD /openapi.json`

This document, headers only.

**Responses:**

- `200`: The document exists; `ETag` says which.
- `304`: Unchanged (`If-None-Match`).

## Model management

The catalog, what is installed and loaded, and how models run.

### `GET /_localbase/auth-profiles`

Download credential profiles.

Ids, origins and header names. Header values never leave the credential file.

**Needs:** `models:manage`.

**Responses:**

- `200`: The profiles.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/backends`

The registered backends, and this device.

**Needs:** `models:read`.

**Responses:**

- `200`: Every backend and how it stands here.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `PUT /_localbase/context-size`

Set the context size of every chat model.

It applies the next time a model loads.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 1024 bytes.

| Field | Type | Required | About |
|---|---|---|---|
| `contextSize` | integer or null | yes | Tokens. `null` goes back to as much as fits in memory. |

**Responses:**

- `200`: The size now in force.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/default-chat-models`

The default chat models, and the one in force.

**Needs:** `models:read`.

**Responses:**

- `200`: The list and the effective choice.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/default-chat-models`

Set the default chat models.

One id makes that model the active one. Each must be an enabled chat model.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 4096 bytes.

| Field | Type | Required | About |
|---|---|---|---|
| `models` | list of string | yes | First choice first, each once. |

**Responses:**

- `200`: The list now in force.
- `400`: Invalid (`validation_failed`), or a model does not qualify (`invalid_request`).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/hf-token`

Whether a Hugging Face token is set.

**Needs:** `models:manage`.

**Responses:**

- `200`: The status.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/hf-token`

Save, clear or check the Hugging Face token.

`save` checks the token with the Hub first, unless `validate` is false. A token the Hub rejects is not saved.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 1024 bytes.

- `action: save`: `token` (required), `validate`
- One of: `action` (required)

**Responses:**

- `200`: The status, with `check` when the Hub was asked.
- `400`: Invalid (`validation_failed`), or the Hub rejected the token (`hf_token_invalid`).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: `validate`: no token is saved or set (`hf_token_missing`). A secret couldn't be encrypted, so nothing was saved: the key to stored secrets is missing or can't be used (`secrets_key_unavailable`).
- `413`: The body is over this route's limit.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/model-backend`

What runs a model here.

**Needs:** `models:read`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model` | query | string |  | The model's id. |

**Responses:**

- `200`: The selection, and the automatic result.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/model-backend`

Choose a model's backend, or go back to automatic.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 64 KiB.

- `action: set`: `backendId` (required), `model` (required), `variantId`
- `action: reset`: `backendId`, `model` (required), `variantId`

**Responses:**

- `200`: The selection now in force.
- `400`: Invalid. A body that is not JSON answers in the management shape (`validation_failed`), anything else in the OpenAI envelope.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `413`: The body is over the 64 KiB limit (`payload_too_large`).
- `499`: The client went away while sending the body (`request_aborted`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/model-discovery`

Search the Hugging Face Hub, preview a repository, add one or install a recipe.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 2048 bytes.

- `action: search`: `kind`, `query`, `sort`
- `action: preview`: `repo` (required)
- `action: add`: `install`, `modelId`, `repo` (required), `selector`
- `action: install-recipe`: `modelId` (required)

**Responses:**

- `200`: The action's answer.
- `400`: Invalid (`validation_failed`), no recipe (`no_recipe`), or the Hub refused it (`hub_rejected`, `hub_auth_required`, `hub_rate_limited`).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: Not in this catalog (`model_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: A built-in or remote entry owns that id (`catalog_conflict`).
- `413`: The body is over this route's limit.
- `502`: The Hub could not be reached or answered badly (`hub_unavailable`, `hub_auth_required`, `hub_rate_limited`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/model-imports`

An import's progress.

**Needs:** `models:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `id` | query | string |  | The job id from starting it. |

**Responses:**

- `200`: The job.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No import with that id (`import_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/model-imports`

Resolve an import source, start the import, or cancel it.

Cancelling differs from cancelling an install, on purpose. An import is identified by its `job`, and cancelling removes what it downloaded, because its source may change between tries. An install is identified by `modelId` and keeps its partial file, because a pinned checksum makes resuming safe.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 64 KiB.

- One of: `action` (required), `allowHttp`, `authProfile`, `backend`, `confirmCustomSource`, `files`, `id`, `name`, `revision`, `sha256`, `source` (required), `task`
- `action: cancel`: `job` (required)

**Responses:**

- `200`: `resolve`: what would be downloaded. `cancel`: the job, usually still `running` for a moment.
- `202`: `start`: the import is running.
- `400`: Invalid. A body that is not JSON answers in the management shape (`validation_failed`). Anything else answers in the OpenAI envelope: `validation_failed`, `import_unresolved`, `import_choose_file`, `custom_source_unconfirmed` or `import_task_required`.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission (`insufficient_permissions`), or this source isn't allowed: `import_private_address`, `import_address_refused`, `import_local_path` or `import_too_many_files`.
- `404`: `cancel`: no import with that id (`import_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: This model is already being imported (`import_running`).
- `413`: The body is over the 64 KiB limit (`payload_too_large`).
- `429`: Too many imports at once (`import_busy`). See `Retry-After`.
- `499`: The client went away while sending the body (`request_aborted`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).
- `507`: Not enough free disk space for this import (`import_no_space`).

### `GET /_localbase/model-management`

Install state of each catalog model.

**Needs:** `models:read`.

**Responses:**

- `200`: The models and the operation last run on each.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/model-management`

Install, remove, uninstall, enable, disable or activate a model, cancel its install, or take up saved changes.

One install runs at a time, in the background. `GET` reports its progress. `models:manage`, or the instance token, cancel and refresh only: this machine's CLI can use the token from the root's lock file, on a request from loopback, for `action: cancel` and `action: refresh` and nothing else. `refresh` has the gateway read the catalog and settings saved under its root again, which the CLI asks for after it changes them. `remove` takes a catalog model or an import out of memory, stops offering it, lets another installed model that is on become the default if it was the default, and deletes its files and any unfinished download, except files another model uses. `uninstall` deletes a catalog model's files only when nothing has it chosen or loaded.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 1024 bytes.

| Field | Type | Required | About |
|---|---|---|---|
| `action` | `install`, `remove`, `uninstall`, `enable`, `disable`, `activate`, `cancel`, `refresh` | yes |  |
| `modelId` | string |  | Required for every action but `refresh`, which takes none. |

**Responses:**

- `200`: Done. A cancelled install answers here with state `cancelled`. A cancel with no install of this model running answers here too, with the operation recorded for it, unchanged, so a retry is safe.
- `202`: An install was accepted and is running, or a cancel has not finished after 5 s, so its state is still `running`.
- `400`: Invalid (`validation_failed`), or not allowed for this model (`invalid_request`).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: `remove` names no catalog model or import (`model_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: Not possible now: `conflict` (including a cancel with no install of this model running and no operation recorded for it, and a `remove` while something else changes the models, which leaves the model as it was), `model_busy` (a `remove` while the model starts or something runs on it), `unsafe_path`, `storage_unavailable` or `insufficient_storage`.
- `413`: The body is over this route's limit.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/models`

The catalog, with this device's state, and the imported models.

Unknown filter values are dropped.

**Needs:** `models:read`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `capability` | query | string |  | Comma-separated capability ids. A model must have them all. |
| `fit` | query | string |  | Comma-separated verdicts: `fits`, `tight` (only a smaller load fits, or one that uses memory kept for the computer), `unlikely` (it needs nearly all memory free, or more than the graphics card's memory), `wont-fit` (never loads here). |
| `installed` | query | `true`, `false` |  | Only installed, or only not installed. |
| `kind` | query | string |  | Comma-separated kinds: `llm`, `stt`, `tts`, `image`, `video`. |
| `license` | query | string |  | Comma-separated: `open`, `conditional`, `prohibited`. |
| `q` | query | string |  | Words to find in the id, name and summary. |
| `reverse` | query | `true`, `false` |  | Reverse the order. |
| `sort` | query | `name`, `size`, `memory`, `fit`, `context` |  | Without one, the catalog's order is kept. |

**Responses:**

- `200`: The models that match.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/models/{model_id}`

One catalog model.

**Needs:** `models:read`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model_id` | path | string | yes | A catalog id from `GET /_localbase/models`. |

**Responses:**

- `200`: The model.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/models/{model_id}/admission`

What a request for this model would meet now.

The real admission's verdict and refusal. It starts, stops and installs nothing. A model can pass and still fail to start.

**Needs:** `models:read`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model_id` | path | string | yes | A catalog id from `GET /_localbase/models`, or an imported model's id. |
| `assumeInstalled` | query | `1` |  | `1` answers the memory question alone, for a model not yet on disk. Its demand is then an estimate. |

**Responses:**

- `200`: The verdict, whichever way it went.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/models/{model_id}/placement`

A model's CPU and GPU placement.

**Needs:** `models:read`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model_id` | path | string | yes | A catalog id from `GET /_localbase/models`, or an imported model's id. |

**Responses:**

- `200`: The stored choice, the loaded split and the next load's.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: Unknown model (`model_not_found`), or planning is off on this gateway (`route_disabled`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `PUT /_localbase/models/{model_id}/placement`

Choose a model's placement.

It applies on the next load and never restarts the model. An unknown model answers 404 before the permission is checked.

**Needs:** `models:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model_id` | path | string | yes | A catalog id from `GET /_localbase/models`, or an imported model's id. |

**Request:** `application/json`. At most 4096 bytes.

| Field | Type | Required | About |
|---|---|---|---|
| `contextSize` | integer |  | Sets the shared context size for all models. |
| `cpuMoeLayers` | integer |  | `custom` only: layers whose experts stay in system memory. |
| `gpuLayers` | integer |  | `custom` only. |
| `mode` | `auto`, `gpu`, `cpu`, `custom` |  | Defaults to `auto`. |

**Responses:**

- `200`: The stored choice, the loaded split and the next load's.
- `400`: Invalid (`validation_failed`), or this device or backend cannot honour it (`placement_unsupported`).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: Unknown model (`model_not_found`), or planning is off on this gateway (`route_disabled`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: The model is loading (`model_loading`), or this cannot fit (`placement_does_not_fit`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `DELETE /_localbase/models/{model_id}/placement`

Go back to automatic placement.

It applies on the next load and never restarts the model. An unknown model answers 404 before the permission is checked.

**Needs:** `models:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model_id` | path | string | yes | A catalog id from `GET /_localbase/models`, or an imported model's id. |

**Responses:**

- `200`: The stored choice, the loaded split and the next load's.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: Unknown model (`model_not_found`), or planning is off on this gateway (`route_disabled`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: The model is loading (`model_loading`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/models/{model_id}/unload`

Unload a loaded model.

Requests holding the model finish first. Its queued requests are refused, and a later request loads it again.

**Needs:** `models:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `model_id` | path | string | yes | A catalog id from `GET /_localbase/models`, or an imported model's id. |
| `wait` | query | `true`, `false` |  | `true` (the default) drains for up to 30 s. `false` refuses at once if anything is in flight. |

**Responses:**

- `200`: Unloaded.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: Unknown (`model_not_found`) or not loaded (`model_not_loaded`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: Still busy: `model_busy`. The model keeps running.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

## Runs

Generation that outlives the connection that started it.

### `GET /_localbase/runs`

The caller's runs.

Newest first, with no prompt or output text.

**Needs:** `any`.

**Responses:**

- `200`: The runs.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: A `--no-auth` gateway refused the request (`no_auth_request_refused`). Any authenticated caller is otherwise admitted.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/v1/audio/speech`

Start a text-to-speech run.

The `/v1/audio/speech` body, at most 32 MiB, and that route's permission. It runs on the server, independent of this connection. A request the route refuses before queueing gets that route's status and error, and no run exists. One stopped before it is queued gets 409 `run_stopped`.

**Needs:** `inference:speech`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `input` | string | yes |  |
| `model` | string | yes |  |
| `response_format` | `wav`, `pcm` |  | Defaults to `wav`, unlike OpenAI. |
| `speed` | `1` |  | Only 1 is accepted. |
| `stream_format` | `audio`, `sse` |  |  |
| `voice` | string | yes | `default`, `harbor`, `willow`, or a custom voice id (`voice-` and 12 hex). |

**Responses:**

- `202`: Accepted. Follow it at `Location`.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: Too many active runs (`too_many_runs`), or a `/v1` refusal.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/v1/audio/transcriptions`

Start a speech-to-text run.

The `/v1/audio/transcriptions` body, at most 32 MiB, and that route's permission. It runs on the server, independent of this connection. A request the route refuses before queueing gets that route's status and error, and no run exists. One stopped before it is queued gets 409 `run_stopped`.

**Needs:** `inference:transcription`.

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `file` | string | yes | The audio. |
| `include[]` | list of string |  |  |
| `language` | string |  | With none, audio is treated as English, even on a multilingual model. Send `auto` to detect, or a code such as `es`. |
| `model` | string |  |  |
| `prompt` | string |  | Names and unusual words to spell right. Ignored with word times, or when the runtime can't detect speech. |
| `response_format` | `json`, `text`, `srt`, `verbose_json`, `vtt` |  |  |
| `temperature` | number |  |  |
| `timestamp_granularities[]` | list of `word`, `segment` |  |  |

**Responses:**

- `202`: Accepted. Follow it at `Location`.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: Too many active runs (`too_many_runs`), or a `/v1` refusal.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/v1/audio/translations`

Start a speech-to-English run.

The `/v1/audio/translations` body, at most 32 MiB, and that route's permission. It runs on the server, independent of this connection. A request the route refuses before queueing gets that route's status and error, and no run exists. One stopped before it is queued gets 409 `run_stopped`.

**Needs:** `inference:transcription`.

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `file` | string | yes | The audio. |
| `include[]` | list of string |  |  |
| `language` | string |  | With none, audio is treated as English, even on a multilingual model. Send `auto` to detect, or a code such as `es`. |
| `model` | string |  |  |
| `prompt` | string |  | Names and unusual words to spell right. Ignored with word times, or when the runtime can't detect speech. |
| `response_format` | `json`, `text`, `srt`, `verbose_json`, `vtt` |  |  |
| `temperature` | number |  |  |
| `timestamp_granularities[]` | list of `word`, `segment` |  |  |

**Responses:**

- `202`: Accepted. Follow it at `Location`.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: Too many active runs (`too_many_runs`), or a `/v1` refusal.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/v1/chat/completions`

Start a chat run.

The `/v1/chat/completions` body, at most 32 MiB, and that route's permission. It runs on the server, independent of this connection. A request the route refuses before queueing gets that route's status and error, and no run exists. One stopped before it is queued gets 409 `run_stopped`.

**Needs:** `inference:chat`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `frequency_penalty` | number |  |  |
| `grammar` | string or null |  | A GBNF grammar for llama.cpp: at most 64 KiB, with groups at most 64 deep. |
| `json_schema` | object or null |  | A schema for llama.cpp, without the strict rules of `response_format`: at most 256 KiB, 64 levels and 500 properties in one object. |
| `logit_bias` | object or null |  |  |
| `max_completion_tokens` | number |  |  |
| `max_tokens` | number |  | Defaults to 4096 when neither limit is sent, capped at the context available. |
| `messages` | list of ChatMessage | yes |  |
| `model` | string | yes | A model id from `GET /v1/models`. Required: there is no default for API callers. |
| `n` | number |  |  |
| `n_predict` | number |  | llama.cpp's name for `max_tokens`. It wins when both are sent. |
| `presence_penalty` | number |  |  |
| `response_format` | object or object |  |  |
| `stop` | string or list of string or null |  |  |
| `stream` | boolean |  |  |
| `temperature` | number |  |  |
| `tool_choice` | `none`, `auto`, `required` or object |  |  |
| `tools` | list of object |  | The `parameters` of all tools can be 256 KiB together, each at most 64 levels deep with 500 properties in one object. |
| `top_p` | number |  |  |
| `user` | string |  |  |

**Responses:**

- `202`: Accepted. Follow it at `Location`.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: Too many active runs (`too_many_runs`), or a `/v1` refusal.
- `499`: The client went away while sending the body. There is no body.
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/v1/images/edits`

Start an image-to-image run.

The `/v1/images/edits` body, at most 32 MiB, and that route's permission. It runs on the server, independent of this connection. A request the route refuses before queueing gets that route's status and error, and no run exists. One stopped before it is queued gets 409 `run_stopped`.

**Needs:** `inference:image`.

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `image` | string |  | A PNG or JPEG, or repeat `image[]` for up to 4. |
| `mask` | string |  |  |
| `model` | string |  |  |
| `n` | number |  |  |
| `prompt` | string | yes |  |
| `response_format` | `url`, `b64_json` |  |  |
| `size` | `256x256`, `512x512`, `512x768`, `768x512`, `768x1024`, `1024x768`, `1024x1024` |  | A model may make fewer: see `sizes` in the model list. With none, the edit has the size of the first picture, scaled down to the model's largest. |

**Responses:**

- `202`: Accepted. Follow it at `Location`.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: Too many active runs (`too_many_runs`), or a `/v1` refusal.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/v1/images/generations`

Start a text-to-image run.

The `/v1/images/generations` body, at most 32 MiB, and that route's permission. It runs on the server, independent of this connection. A request the route refuses before queueing gets that route's status and error, and no run exists. One stopped before it is queued gets 409 `run_stopped`.

**Needs:** `inference:image`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `cfg_scale` | number |  |  |
| `lora_strength` | number |  |  |
| `model` | string |  | Defaults to the active image model. |
| `n` | number |  |  |
| `negative_prompt` | string |  |  |
| `prompt` | string | yes |  |
| `quality` | `standard`, `hd` |  |  |
| `response_format` | `url`, `b64_json` |  |  |
| `seed` | integer |  | Exact. With none, the API uses 42, so the same prompt gives the same image. |
| `size` | `256x256`, `512x512`, `512x768`, `768x512`, `768x1024`, `1024x768`, `1024x1024` |  | A model may make fewer: see `sizes` in the model list. With none, 512x512. |
| `steps` | integer |  |  |
| `style` | `vivid`, `natural` |  |  |
| `user` | string |  |  |

**Responses:**

- `202`: Accepted. Follow it at `Location`.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: Too many active runs (`too_many_runs`), or a `/v1` refusal.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/v1/systemone`

Start a decision run.

The `/v1/systemone` body, at most 32 MiB, and that route's permission. It runs on the server, independent of this connection. A request the route refuses before queueing gets that route's status and error, and no run exists. One stopped before it is queued gets 409 `run_stopped`.

**Needs:** `inference:decision`.

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `files` | list of string |  | `data:image/…;base64,` or `data:audio/…;base64,` URLs. |
| `images` | list of string |  | The same as files. |
| `model` | string | yes |  |
| `questions` | object | yes | By question id; `instructions` defaults to the id. |
| `state` | string or object or array or null |  | What the questions are about. |

**Responses:**

- `202`: Accepted. Follow it at `Location`.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such thing (`model_not_found`, or the route's own code).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It cannot run as configured, and retrying will not help: `model_install_consent_required`, `backend_not_selected`, `backend_unavailable`, `model_assets_missing`.
- `413`: The body is over this route's limit.
- `422`: This model can never fit on this computer, even idle (`model_too_large`). Retrying will not help.
- `429`: Too many active runs (`too_many_runs`), or a `/v1` refusal.
- `501`: The model lacks the projector for the files sent.
- `502`: The backend failed or answered something unusable (`upstream_error`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/runs/{run_id}`

A run, with its output so far.

**Needs:** `any`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `run_id` | path | string | yes | `run_` and 32 hex digits, from creating a run. |

**Responses:**

- `200`: The run.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: A `--no-auth` gateway refused the request (`no_auth_request_refused`). Any authenticated caller is otherwise admitted.
- `404`: No such run (`run_not_found`). Another caller's run answers the same, and this comes before the method is checked.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `DELETE /_localbase/runs/{run_id}`

Dismiss a run.

Stops it if active, then deletes it and its checkpoint.

**Needs:** `any`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `run_id` | path | string | yes | `run_` and 32 hex digits, from creating a run. |

**Responses:**

- `200`: Deleted.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: A `--no-auth` gateway refused the request (`no_auth_request_refused`). Any authenticated caller is otherwise admitted.
- `404`: No such run (`run_not_found`). Another caller's run answers the same, and this comes before the method is checked.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/runs/{run_id}/cancel`

Stop a run.

The only thing that cancels a run. Stopping a finished run changes nothing.

**Needs:** `any`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `run_id` | path | string | yes | `run_` and 32 hex digits, from creating a run. |

**Responses:**

- `200`: The run, with partial output kept.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: A `--no-auth` gateway refused the request (`no_auth_request_refused`). Any authenticated caller is otherwise admitted.
- `404`: No such run (`run_not_found`). Another caller's run answers the same, and this comes before the method is checked.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/runs/{run_id}/events`

Follow a run.

Everything after `Last-Event-ID` or `after`, then live, until the `end` event. Events are `status`, `chunk`, `error`, `snapshot` and `end`. An `error` event's data is `{"error": …}`, with the same error as the run's own read. A restarted gateway sends only `snapshot` and `end`.

**Needs:** `any`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `Last-Event-ID` | header | string |  | The last event id seen. |
| `run_id` | path | string | yes | `run_` and 32 hex digits, from creating a run. |
| `after` | query | integer |  | The last event id seen. `Last-Event-ID` takes precedence. |

**Responses:**

- `200`: Server-sent events.
- `400`: The event cursor isn't a whole number, 0 or more (`invalid_event_cursor`).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: A `--no-auth` gateway refused the request (`no_auth_request_refused`). Any authenticated caller is otherwise admitted.
- `404`: No such run (`run_not_found`). Another caller's run answers the same, and this comes before the method is checked.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/runs/{run_id}/result`

A completed media run's result.

**Needs:** `any`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `run_id` | path | string | yes | `run_` and 32 hex digits, from creating a run. |

**Responses:**

- `200`: The `/v1` response body, in its own content type.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: A `--no-auth` gateway refused the request (`no_auth_request_refused`). Any authenticated caller is otherwise admitted.
- `404`: No such run (`run_not_found`). Another caller's run answers the same, and this comes before the method is checked.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: No result to fetch: not completed, not a media run, or the gateway restarted (`run_result_unavailable`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

## Access

Who may sign in from a browser, and with what permissions.

### `GET /_localbase/access-management`

Browser access settings, policy and users.

**Needs:** `access:read`.

**Responses:**

- `200`: Everything, without secrets.
- `401`: The key is missing or not accepted (`invalid_api_key`).
- `403`: The key lacks the permission (`insufficient_permissions`, in the management shape). A key can't give out more than it holds (`exceeds_caller_permissions`, `exceeds_caller_expiry`). A `--no-auth` gateway refusing the request answers in the OpenAI envelope (`no_auth_request_refused`).
- `405`: Wrong method. There is no body; see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/access-management`

Change browser access, a policy or a user.

`test-policy` needs `access:read`, and every other action `access:manage`. The body is checked before the action's permission, so either permission gets 400 for an invalid body.

**Needs:** `access:manage`.

**Request:** `application/json`. At most 64 KiB, with exactly the action's fields.

- `action: configure-cloudflare`: `origin` (required), `permissions` (required), `provider` (required)
- `action: upsert-oidc`: `origin` (required), `permissions` (required), `registration` (required)
- `action: upsert-magic-link`: `origin` (required), `permissions` (required), `registration` (required)
- `action: remove-registration`: `registrationId` (required)
- `action: disable`
- `action: configure-email-delivery`: `config` (required)
- `action: disable-email-delivery`
- `action: test-email-delivery`: `to` (required)
- `action: invite-user`: `email` (required), `issuer`, `roles` (required), `sendEmail`
- `action: replace-user-roles`: `email` (required), `roles` (required)
- `action: enable-user`: `email` (required)
- `action: disable-user`: `email` (required)
- `action: remove-user`: `email` (required)
- `action: sign-out-user`: `email` (required)
- `action: apply-policy`: `expectedPolicyRevision` (required), `policy` (required)
- `action: clear-policy`: `expectedPolicyRevision` (required)
- `action: test-policy`: `identity` (required)

**Responses:**

- `200`: The action's answer.
- `201`: `invite-user`.
- `400`: The request is invalid: `validation_failed`, `role_not_found`, or a binding with no sign-in provider or an unknown one (`issuer_required`, `issuer_unknown`).
- `401`: The key is missing or not accepted (`invalid_api_key`).
- `403`: The key lacks the permission (`insufficient_permissions`, in the management shape). A key can't give out more than it holds (`exceeds_caller_permissions`, `exceeds_caller_expiry`). A `--no-auth` gateway refusing the request answers in the OpenAI envelope (`no_auth_request_refused`).
- `404`: Not found: `registration_not_found` or `managed_user_not_found`.
- `405`: Wrong method. There is no body; see the `Allow` header.
- `409`: Not possible now: `provider_not_configured`, `policy_not_configured`, `email_delivery_not_configured`, `email_delivery_unreadable` (email-delivery.json can't be read; the message says why), `email_delivery_in_use`, `managed_user_exists`, `policy_conflict`, `policy_revision_conflict` or `would_lock_out_admins`. A secret couldn't be encrypted, so nothing was saved: the key to stored secrets is missing or can't be used (`secrets_key_unavailable`).
- `413`: The body is over the 64 KiB limit (`payload_too_large`).
- `499`: The client went away while sending the body (`request_aborted`).
- `502`: The email could not be sent (`email_delivery_failed`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/local-sessions`

Local sign-in sessions.

**Needs:** `sessions:read`.

**Responses:**

- `200`: Live sessions, most recently used first. Never a token.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/local-sessions`

End one local session, or all of them.

**Needs:** `sessions:revoke`.

**Request:** `application/json`. At most 1024 bytes.

- `action: revoke`: `id` (required)
- `action: revoke-all`: `id`

**Responses:**

- `200`: Done.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

## Keys

Scoped API keys.

### `GET /_localbase/api-keys`

List API keys.

**Needs:** `keys:read`.

**Responses:**

- `200`: The keys.
- `401`: The key is missing or not accepted (`invalid_api_key`).
- `403`: The key lacks the permission (`insufficient_permissions`, in the management shape). A key can't give out more than it holds (`exceeds_caller_permissions`, `exceeds_caller_expiry`). A `--no-auth` gateway refusing the request answers in the OpenAI envelope (`no_auth_request_refused`).
- `405`: Wrong method. There is no body; see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/api-keys`

Create, rotate, revoke or rescope a key.

You can't revoke the key you are using or remove `access:manage` from it, and the last holder of `access:manage` can't lose it.

**Needs:** `keys:manage`.

**Request:** `application/json`. At most 64 KiB.

- `action: create`: `expiresDays`, `name` (required), `scopes` (required)
- One of: `action` (required), `keyId` (required)
- `action: set-scopes`: `keyId` (required), `scopes` (required)

**Responses:**

- `200`: `rotate` has the new secret; `revoke` and `set-scopes` do not.
- `201`: `create`.
- `400`: The request is invalid (`validation_failed`).
- `401`: The key is missing or not accepted (`invalid_api_key`).
- `403`: The key lacks the permission (`insufficient_permissions`, in the management shape). A key can't give out more than it holds (`exceeds_caller_permissions`, `exceeds_caller_expiry`). A `--no-auth` gateway refusing the request answers in the OpenAI envelope (`no_auth_request_refused`).
- `404`: No such key (`key_not_found`).
- `405`: Wrong method. There is no body; see the `Allow` header.
- `409`: This would lock someone out (`would_lock_out_admins`).
- `413`: The body is over the 64 KiB limit (`payload_too_large`).
- `499`: The client went away while sending the body (`request_aborted`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

## Host

What this computer is doing.

### `PUT /_localbase/computer-name`

Name this computer.

**Needs:** `models:manage`.

**Request:** `application/json`. At most 1024 bytes.

| Field | Type | Required | About |
|---|---|---|---|
| `name` | string | yes | Trimmed, then at most 64 characters, with no control characters. Empty goes back to the machine's name. |

**Responses:**

- `200`: The name now in force.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/host`

What this computer is doing.

Read-only, and it starts nothing. Figures come from one shared sample a second.

**Needs:** `models:read`.

**Responses:**

- `200`: The memory and activity figures.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/update`

Whether a newer version is known.

Reads what is stored, and makes no request. The check is off by default.

**Needs:** `models:read`.

**Responses:**

- `200`: What is stored.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `501`: This modality is not enabled on this gateway (`route_disabled`).

### `POST /_localbase/update`

Turn the daily check on or off.

`access:manage` also works. On, the gateway makes one request a day to GitHub, sending nothing about this computer. Nothing here installs anything.

**Needs:** `system:manage` or `access:manage`.

**Request:** `application/json`. At most 4 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `action` | `set-check` | yes |  |
| `enabled` | boolean | yes |  |

**Responses:**

- `200`: Done.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `413`: The body is over this route's limit.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/usage`

Requests, tokens, errors and latency, as hourly totals.

Any authenticated caller sees its own usage. Asking for `scope=all`, or naming another principal, needs `models:manage` or `system:read`, and answers 403 otherwise, not an empty result.

**Needs:** `any`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `from` | query | string |  | Start, RFC 3339, instead of `range`. |
| `group` | query | list of `principal`, `model`, `route` |  | Break down by these. Repeatable. |
| `model` | query | string |  | One model's id. |
| `principal` | query | string |  | One principal's id. Naming another needs `scope=all`. |
| `range` | query | `24h`, `7d`, `30d` |  | How far back. Defaults to `7d`. |
| `route` | query | `chat`, `embeddings`, `decision`, `speech`, `transcription`, `translation`, `image`, `image-edit`, `video` |  | One route. |
| `scope` | query | `self`, `all` |  | `self` is your own usage, the default. `all` needs `models:manage` or `system:read`. |
| `to` | query | string |  | End, RFC 3339, instead of `range`. |

**Responses:**

- `200`: The totals, including counts not yet written.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/usage`

Clear the totals, or change retention or recording.

`access:manage` also works. This machine's CLI can use the instance token from the root's lock file, on a request from loopback. Clearing removes the counts in memory too.

**Needs:** `system:manage` or `access:manage`.

**Request:** `application/json`. At most 4 KiB.

- `action: clear`: `before`
- `action: set-retention`: `days` (required)
- `action: set-recording`: `enabled` (required)

**Responses:**

- `200`: Done.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `413`: The body is over this route's limit.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

## Voices

Custom speech voices, each from a consented recording.

### `GET /_localbase/voices`

Custom voices, limits and the consent statement.

**Needs:** `models:read`.

**Responses:**

- `200`: The voices.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/voices`

Add a voice from a reference recording.

**Needs:** `models:manage`.

**Request:** `multipart/form-data`.

| Field | Type | Required | About |
|---|---|---|---|
| `audio` | string | yes | A WAV of speech. Only its bytes count, not its filename or declared type. |
| `consent` | `true` | yes | You have the right to use this voice. |
| `name` | string | yes | Normalized and trimmed. No control characters, no built-in voice's name, and nothing shaped like a voice id. |

**Responses:**

- `201`: Added.
- `400`: Invalid: `validation_failed`, `invalid_voice_name`, `consent_required`, `unsupported_audio_format`, `audio_too_short`, `audio_too_long` or `audio_silent`.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: `voice_name_taken` or `voice_limit_reached`.
- `413`: Over the upload limit (`audio_too_large`).
- `415`: Not multipart form data (`unsupported_media_type`).
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/voices/{voice_id}`

One voice.

**Needs:** `models:read`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `voice_id` | path | string | yes | `voice-` and 12 hex digits. |

**Responses:**

- `200`: The voice.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such voice (`voice_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `PATCH /_localbase/voices/{voice_id}`

Rename a voice.

**Needs:** `models:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `voice_id` | path | string | yes | `voice-` and 12 hex digits. |

**Request:** `application/json`. At most 1024 bytes.

| Field | Type | Required | About |
|---|---|---|---|
| `name` | string | yes | Normalized and trimmed. No control characters, no built-in voice's name, and nothing shaped like a voice id. |

**Responses:**

- `200`: Renamed.
- `400`: Invalid: `validation_failed` or `invalid_voice_name`.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such voice (`voice_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: Another voice uses that name (`voice_name_taken`).
- `413`: The body is over this route's limit.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `DELETE /_localbase/voices/{voice_id}`

Delete a voice and its recording.

**Needs:** `models:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `voice_id` | path | string | yes | `voice-` and 12 hex digits. |

**Responses:**

- `200`: Deleted.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such voice (`voice_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/voices/{voice_id}/audio`

A voice's normalized reference recording.

A recording of a person, so only managers can replay it. A file that no longer matches its checksum answers 404.

**Needs:** `models:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `voice_id` | path | string | yes | `voice-` and 12 hex digits. |

**Responses:**

- `200`: The WAV.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such voice (`voice_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `501`: This modality is not enabled on this gateway (`route_disabled`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

## Tools

Tool servers that people add for their own chats.

### `GET /_localbase/tools`

Your tool servers.

With what each offered when it was last asked. Nobody else sees them.

**Needs:** `tools:manage`.

**Responses:**

- `200`: Your servers.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/tools`

Add a tool server.

A server that speaks the Model Context Protocol over Streamable HTTP. It is asked for its tools, and isn't kept when that fails. A server on the internet needs `https`. Redirects aren't followed.

**Needs:** `tools:manage`.

**Request:** `application/json`. At most 16 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `address` | string | yes | Its MCP endpoint, such as `https://tools.example/mcp`. |
| `header` | string |  | The header the secret goes in. Empty: `Authorization: Bearer`. |
| `name` | string | yes | 1 to 40 characters. |
| `own_network` | boolean |  | It is on this computer or its network. Takes `system:manage`. |
| `secret` | string |  | Never returned. |

**Responses:**

- `200`: The server, its tools on.
- `400`: Something given is wrong (`validation_failed`), or there are 20 already.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: A secret couldn't be encrypted, so nothing was saved: the key to stored secrets is missing or can't be used (`secrets_key_unavailable`).
- `422`: The address is on your own network, and that wasn't chosen (`tool_server_own_network`). Only a caller with `system:manage` is told.
- `429`: Too many of your tools are being used at once (`tools_busy`).
- `502`: The server can't be used: `tool_server_unreachable`, `tool_server_sign_in`, `tool_server_refused` or `tool_server_failed`.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).
- `504`: It took too long (`tool_server_slow`).

### `POST /_localbase/tools/ready`

The tools of some of your servers, up to date.

A list older than ten minutes is asked for again. A server that fails comes back with an `error` in place of its tools.

**Needs:** `tools:manage`.

**Request:** `application/json`. At most 16 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `servers` | list of string | yes |  |

**Responses:**

- `200`: The servers.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `PATCH /_localbase/tools/{id}`

Change a tool server.

What is left out stays. Anything but the name asks the server for its tools again. At another address nothing runs without asking, and at another origin the secret has to be given again.

**Needs:** `tools:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `id` | path | string | yes | The tool server's `id`. |

**Request:** `application/json`. At most 16 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `address` | string |  | Its MCP endpoint, such as `https://tools.example/mcp`. |
| `header` | string |  | The header the secret goes in. Empty: `Authorization: Bearer`. |
| `name` | string |  | 1 to 40 characters. |
| `own_network` | boolean |  | It is on this computer or its network. Takes `system:manage`. |
| `secret` | string |  | Never returned. |

**Responses:**

- `200`: The server.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: None of your tool servers has that id (`tool_server_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: A secret couldn't be encrypted, so nothing was saved: the key to stored secrets is missing or can't be used (`secrets_key_unavailable`).
- `422`: The address is on your own network, and that wasn't chosen (`tool_server_own_network`). Only a caller with `system:manage` is told.
- `429`: Too many of your tools are being used at once (`tools_busy`).
- `502`: The server can't be used: `tool_server_unreachable`, `tool_server_sign_in`, `tool_server_refused` or `tool_server_failed`.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).
- `504`: It took too long (`tool_server_slow`).

### `DELETE /_localbase/tools/{id}`

Remove a tool server.

With its secret and what you allowed.

**Needs:** `tools:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `id` | path | string | yes | The tool server's `id`. |

**Responses:**

- `200`: Removed.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: None of your tool servers has that id (`tool_server_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/tools/{id}/call`

Call a tool.

Neither the inputs nor the result is logged. A tool that fails is a 200 with `failed`.

**Needs:** `tools:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `id` | path | string | yes | The tool server's `id`. |

**Request:** `application/json`. At most 256 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `approved` | boolean |  | The person allowed this call. Needed unless the tool always runs. |
| `arguments` | object | yes |  |
| `digest` | string | yes | Of the tool as you saw it. |
| `tool` | string | yes |  |

**Responses:**

- `200`: What the tool said.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: None of your tool servers has that id (`tool_server_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It can't run now: `tool_needs_approval`, `tool_changed`, `tool_gone` or `tool_off`.
- `429`: Too many of your tools are being used at once (`tools_busy`).
- `502`: The server can't be used: `tool_server_unreachable`, `tool_server_sign_in`, `tool_server_refused` or `tool_server_failed`.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).
- `504`: It took too long (`tool_server_slow`).

### `POST /_localbase/tools/{id}/refresh`

Ask a server for its tools again.

Tools it didn't have before are off.

**Needs:** `tools:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `id` | path | string | yes | The tool server's `id`. |

**Responses:**

- `200`: The server.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: None of your tool servers has that id (`tool_server_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `429`: Too many of your tools are being used at once (`tools_busy`).
- `502`: The server can't be used: `tool_server_unreachable`, `tool_server_sign_in`, `tool_server_refused` or `tool_server_failed`.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).
- `504`: It took too long (`tool_server_slow`).

### `PATCH /_localbase/tools/{id}/tool`

Turn a tool on or off, or let it always run.

Send either `on` or `always`.

**Needs:** `tools:manage`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `id` | path | string | yes | The tool server's `id`. |

**Request:** `application/json`. At most 16 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `always` | boolean |  | Run it without asking. Not for a tool with `always_asks`. |
| `digest` | string | yes | Of the tool as you saw it. |
| `on` | boolean |  |  |
| `tool` | string | yes |  |

**Responses:**

- `200`: The server.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: None of your tool servers has that id (`tool_server_not_found`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: The tool isn't what you saw: `tool_changed` or `tool_gone`.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

## Web search

The person's own search service, and the pages it finds.

### `GET /_localbase/web-search`

Which search service Chat uses.

**Needs:** `system:manage`.

**Responses:**

- `200`: The service, without its key. What comes after `service` is only there for one that isn't a SearXNG.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/web-search`

Set, test or turn off web search.

The service is a SearXNG of your own with its JSON format on, or another that answers in JSON. `save` and `test` search it for one fixed word, and `save` keeps nothing when that fails. Places in the answer that are left empty are worked out from it. What is left out stays as it is saved, or is the service's usual. The key is never given back, and is only for the address it was saved with: another one takes it again. The address may be on this computer's network, and with a key it must otherwise be https. The first time a caller with `access:manage` saves one, roles that are older than `web:search` and hold every permission from before it get it.

**Needs:** `system:manage`.

**Request:** `application/json`. At most 8 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `action` | `save`, `test`, `clear` | yes |  |
| `address` | string |  | Defaults to the saved one. |
| `key` | string |  | Left out or empty: the saved one, for the same address. |
| `key_in` | `header`, `field`, `none` |  |  |
| `key_name` | string |  | The header or field for the key. Empty with `header` is `Authorization: Bearer`. |
| `method` | `get`, `json`, `form` |  | How a service other than SearXNG gets its fields: in the address, or in the body as JSON or as a form. |
| `per_day` | integer |  | Searches a day at most, counted from midnight UTC. 0 is any number. |
| `query_field` | string |  | The field for the search words. |
| `results_at` | string |  | Where the list of results is: names joined by dots, or `.` for the answer itself. |
| `service` | string |  | `searxng`, `kagi`, `marginalia` or `other`. Without it, the kind that is saved, or a SearXNG when none is. |
| `text_field` | string |  |  |
| `title_field` | string |  |  |
| `url_field` | string |  |  |

**Responses:**

- `200`: What is in force, or what was tested.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: Nothing was saved: the key can't be encrypted (`secrets_key_unavailable`), or the saved service was changed or turned off during the test (`web_search_changed`): read the settings again, then save again.
- `502`: The search service failed: `web_search_unreachable`, `web_search_no_json` (a SearXNG's JSON format is off), `web_search_key` (the key is refused or missing) or `web_search_failed`.
- `503`: The search service refuses more searches for now (`web_search_busy`), or the settings can't be read (`service_unavailable`).

### `POST /_localbase/web-search/page`

Read a page that a search found or a page links to.

As text, up to 20,000 characters, with its links that have to do with what it is read for. An address can't be given, only the `ref` of a result or of a link in a page you read, from the last hour. The site sees this computer's address. Redirects to private addresses are refused, and robots.txt is respected.

**Needs:** `web:search`.

**Request:** `application/json`. At most 8 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `about` | string |  | What the page is read for, such as the search words. Its links are chosen by the first 500 characters. It isn't logged or passed on. Without it, only a page that is mostly links comes with any. |
| `ref` | string | yes |  |

**Responses:**

- `200`: The page.
- `400`: The reference isn't of one of your recent results, or of a link in one (`web_page_not_a_result`).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: No search service is set (`web_search_not_configured`).
- `422`: The page can't be read: `web_page_blocked`, `web_page_not_text` or `web_page_failed`.
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/web-search/query`

Search the web.

The search service gets the words and nothing else. Neither they nor the results are logged or counted.

**Needs:** `web:search`.

**Request:** `application/json`. At most 8 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `query` | string | yes |  |

**Responses:**

- `200`: At most eight public web pages.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: No search service is set (`web_search_not_configured`).
- `429`: The day's searches are used up (`web_search_limit`).
- `502`: The search service failed: `web_search_unreachable`, `web_search_no_json` (a SearXNG's JSON format is off), `web_search_key` (the key is refused or missing) or `web_search_failed`.
- `503`: The search service refuses more searches for now (`web_search_busy`), or the settings can't be read (`service_unavailable`).

## Research

Questions that take many searches and pages, for Chat.

### `GET /_localbase/research`

The caller's research.

Newest first. At most one is going.

**Needs:** `web:search`.

**Responses:**

- `200`: The research kept for the caller.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `POST /_localbase/research`

Plan research on the web.

The model splits the question into sub-questions, and the plan then waits for its start: nothing is searched before. The model is asked as the caller, so this also takes `inference:chat`. A plan of the caller's that was never started is replaced. Nothing asked, searched, read or written is logged. A research is deleted 24 hours after it ended.

**Needs:** `web:search`.

**Request:** `application/json`. At most 64 KiB.

| Field | Type | Required | About |
|---|---|---|---|
| `context` | string |  | What was said before, for what the question refers to. Only the plan sees it, and only its last 4,000 characters. |
| `first_source` | integer |  | The number of the first source. |
| `model` | string | yes | The chat model that does the research. |
| `question` | string | yes |  |

**Responses:**

- `202`: The research, being planned.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: One of the caller's is going (`research_running`), or no search service is set (`web_search_not_configured`).
- `429`: As many are going as the gateway allows (`research_busy`), or the day's searches are used up (`web_search_limit`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `GET /_localbase/research/{research_id}`

A research and its report.

Answers 204 when nothing changed since the version in `after`.

**Needs:** `web:search`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `research_id` | path | string | yes | The research's `id`. |
| `after` | query | integer |  | A `version` already seen. |

**Responses:**

- `200`: The research.
- `204`: Nothing changed.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such research (`research_not_found`), or somebody else's.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `DELETE /_localbase/research/{research_id}`

Delete a research.

Stops it if it is going.

**Needs:** `web:search`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `research_id` | path | string | yes | The research's `id`. |

**Responses:**

- `200`: Deleted.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such research (`research_not_found`), or somebody else's.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `POST /_localbase/research/{research_id}/delivered`

Say that a chat has the report.

A chat that has kept the report says so. The research then isn't offered to other pages, and goes first when more than 5 are kept. It changes nothing for one that isn't `done`.

**Needs:** `web:search`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `research_id` | path | string | yes | The research's `id`. |

**Responses:**

- `200`: The research.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such research (`research_not_found`), or somebody else's.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

### `POST /_localbase/research/{research_id}/finish`

Write the report now.

Ends the searching and writes the report from what was found, also after a stop or a failure.

**Needs:** `web:search`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `research_id` | path | string | yes | The research's `id`. |

**Responses:**

- `202`: The research, being written up or done.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such research (`research_not_found`), or somebody else's.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: Nothing was found to write up (`research_nothing_found`), or another of the caller's is going (`research_running`).
- `429`: As many are going as the gateway allows (`research_busy`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/research/{research_id}/start`

Start a planned research.

With the sub-questions as they are now. It then searches the web and reads pages by itself, within the limits in `most`, and what it finds decides what it searches for next.

**Needs:** `web:search`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `research_id` | path | string | yes | The research's `id`. |

**Request:** `application/json`.

| Field | Type | Required | About |
|---|---|---|---|
| `parts` | list of string | yes |  |

**Responses:**

- `202`: The research, started.
- `400`: The request is invalid (`validation_failed` and more specific codes).
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such research (`research_not_found`), or somebody else's.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.
- `409`: It isn't waiting to be started (`research_not_planned`), or another of the caller's is going (`research_running`).
- `429`: As many are going as the gateway allows (`research_busy`), or the day's searches are used up (`web_search_limit`).
- `503`: Try again: memory pressure (`insufficient_memory`), a restarting backend (`service_unavailable`), a model being unloaded (`model_unloading`), a failed start (`backend_startup_failed`), a speech runtime stopped because it was stuck (`backend_busy`), a backend that placed its work differently from the plan (`placement_mismatch`).

### `POST /_localbase/research/{research_id}/stop`

Stop a research.

It keeps what it found. Stopping one that ended changes nothing.

**Needs:** `web:search`.

**Parameters:**

| Name | In | Type | Required | About |
|---|---|---|---|---|
| `research_id` | path | string | yes | The research's `id`. |

**Responses:**

- `200`: The research, stopped.
- `401`: The key is missing or not accepted (`invalid_api_key`). A request carrying `Origin` or `Sec-Fetch-Site` never authenticates with a key.
- `403`: The key lacks the permission this route needs (`insufficient_permissions`).
- `404`: No such research (`research_not_found`), or somebody else's.
- `405`: Wrong method (`method_not_allowed`); see the `Allow` header.

## Error codes

Every code this gateway's own routes answer with. `error.code` can also hold a code a backend sent, or null. A later version can add codes, so handle one you don't know by its HTTP status. Two can answer any route: `request_timeout` (408), when a request's body stops arriving, and `too_busy` (503), when there are too many open connections.

- `audio_silent`
- `audio_too_large`
- `audio_too_long`
- `audio_too_short`
- `backend_busy`
- `backend_not_selected`
- `backend_startup_failed`
- `backend_unavailable`
- `catalog_conflict`
- `conflict`
- `consent_required`
- `context_length_exceeded`
- `custom_source_unconfirmed`
- `email_delivery_failed`
- `email_delivery_in_use`
- `email_delivery_not_configured`
- `email_delivery_unreadable`
- `exceeds_caller_expiry`
- `exceeds_caller_permissions`
- `experimental_model_not_allowed`
- `hf_token_invalid`
- `hf_token_missing`
- `hub_auth_required`
- `hub_rate_limited`
- `hub_rejected`
- `hub_unavailable`
- `import_address_refused`
- `import_busy`
- `import_cancelled`
- `import_choose_file`
- `import_local_path`
- `import_no_space`
- `import_not_found`
- `import_private_address`
- `import_running`
- `import_task_required`
- `import_timed_out`
- `import_too_large`
- `import_too_many_files`
- `import_unresolved`
- `inference_queue_full`
- `inference_queue_timeout`
- `insufficient_memory`
- `insufficient_permissions`
- `insufficient_storage`
- `invalid_api_key`
- `invalid_event_cursor`
- `invalid_json_schema`
- `invalid_request`
- `invalid_voice_name`
- `issuer_required`
- `issuer_unknown`
- `key_not_found`
- `managed_user_exists`
- `managed_user_not_found`
- `method_not_allowed`
- `model_assets_missing`
- `model_busy`
- `model_hardware_ineligible`
- `model_install_consent_required`
- `model_loading`
- `model_not_found`
- `model_not_loaded`
- `model_too_large`
- `model_unloading`
- `no_auth_request_refused`
- `no_recipe`
- `payload_too_large`
- `placement_does_not_fit`
- `placement_mismatch`
- `placement_unsupported`
- `policy_conflict`
- `policy_not_configured`
- `policy_revision_conflict`
- `provider_not_configured`
- `registration_not_found`
- `remote_media_not_allowed`
- `request_aborted`
- `request_timeout`
- `research_busy`
- `research_not_found`
- `research_not_planned`
- `research_nothing_found`
- `research_running`
- `role_not_found`
- `route_disabled`
- `run_not_found`
- `run_result_unavailable`
- `run_stopped`
- `runs_memory_full`
- `secrets_key_unavailable`
- `service_unavailable`
- `storage_unavailable`
- `structured_output_validation_failed`
- `too_busy`
- `too_many_runs`
- `tool_changed`
- `tool_gone`
- `tool_needs_approval`
- `tool_off`
- `tool_server_busy`
- `tool_server_failed`
- `tool_server_not_found`
- `tool_server_own_network`
- `tool_server_refused`
- `tool_server_sign_in`
- `tool_server_slow`
- `tool_server_unreachable`
- `tools_busy`
- `ui_access_denied`
- `unsafe_path`
- `unsupported_audio_format`
- `unsupported_json_schema`
- `unsupported_media_type`
- `unsupported_model_capability`
- `upstream_error`
- `validation_failed`
- `video_generation_failed`
- `video_job_busy`
- `video_job_not_found`
- `voice_limit_reached`
- `voice_name_taken`
- `voice_not_found`
- `voice_not_supported`
- `web_page_blocked`
- `web_page_failed`
- `web_page_not_a_result`
- `web_page_not_text`
- `web_search_busy`
- `web_search_changed`
- `web_search_failed`
- `web_search_key`
- `web_search_limit`
- `web_search_no_json`
- `web_search_not_configured`
- `web_search_unreachable`
- `would_lock_out_admins`
