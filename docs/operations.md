# Operating LocalBase

`local-base status` shows whether the service and the gateway are running, `local-base doctor` checks the computer and the settings, and `local-base smoke` sends one real request.

## Queues

Each type of model (chat, transcription, speech, images and video) has its own queue. Requests run in the order they arrive, even when they name different models, so a request for another model waits for the ones ahead of it before LocalBase switches.

- **At once:** chat runs as many requests as the model has slots (`configure --parallel`), or fewer when the context leaves each under 2,048 tokens. Every other type runs one.
- **Waiting:** up to 16 requests for each type, for up to 60 seconds. Past that, a request answers 429 with `inference_queue_full` or `inference_queue_timeout`, and `Retry-After`.

Change the limits when you start the gateway yourself:

```bash
local-base serve --inference-queue-capacity 32 --inference-queue-timeout-ms 90000
```

The time limit covers waiting only, not loading a model or writing an answer. To cancel, close the connection. A client that stops reading for a minute is disconnected.

## Runs from the web interface

Generation started in the web interface carries on when you close the page. Its output is held in memory, and in `<root>/runs/` as plain text, until you dismiss it or 30 minutes after it ends.

One chat run can hold 32 MiB, and all runs together 256 MiB. A run that goes over ends `failed` with what it had. A request body being uploaded counts by its declared size, or by the route's limit when it declares none. When the total is full, new runs are refused with `runs_memory_full` until you remove finished ones. `serve --run-memory-limit-mib` and `--runs-memory-limit-mib` change this.

A run in progress when the gateway stops comes back as `interrupted`, with the output it had.

A [research](web-search.md#research-a-question) isn't a run. It is kept in `<root>/research/`, and one that is going when the gateway stops can be written up from what it had.

## Health checks

| Route | Answers |
| --- | --- |
| `GET /health` | 200 if the gateway is running, with the state of each type of model |
| `GET /health/ready` | 200 if at least one type of model can accept a request. Otherwise 503, with the reason `no_request_admission` or `gateway_stopping` |

Neither needs a key or starts a model. Being ready doesn't mean a model is loaded.

After a deployment, run `local-base smoke`. It checks `/health`, then sends a short request to the default chat model with a temporary key, and exits 1 if either fails. `--switch-to <model>` also tries a switch to another model and back, which interrupts other people using it.

## Logs

```bash
local-base logs --follow
local-base logs --level error --since 2026-11-01T00:00:00Z
local-base logs --request-id <id>     # from the x-localbase-request-id header
local-base logs --audit               # who changed what
```

Logs are JSON lines in `<root>/logs/events.jsonl`, rotated at 10 MiB with five old files kept. `audit.jsonl` is rotated the same way. Prompts, replies and credentials are removed before anything is written.

**`serve --log-level debug` also logs what each runtime prints,** which can include parts of a prompt. Use it for a short time, and look before you share those logs.

`local-base diagnostics` makes a redacted ZIP for a bug report, and sends nothing.

## Telemetry

Nothing is exported by default. To send traces, logs and metrics to an OpenTelemetry collector over OTLP/HTTP, save its base address and restart:

```bash
local-base configure --otel-endpoint http://127.0.0.1:4318 --otel-sample-ratio 25
local-base restart
```

`--otel-headers` adds headers, such as a collector's token. `--otel-sample-ratio` is the percentage of traces to keep, 100 by default. The standard `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, their trace and log forms, `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG` override the saved settings. Metrics need the base endpoint. Only the gateway exports. A command that asks the gateway for something shows up as that request.

To scrape metrics with Prometheus instead, use `GET /metrics` with a key that has `system:read`:

```bash
local-base keys create --name prometheus --scopes system:read
```

Metrics cover request times, tokens, queue waits, time to first token, refusals, and how often runtimes start and stop. A response that isn't streamed also has a `Server-Timing` header.

### Read a trace

Each request is one trace. This chat had to switch models first, which took most of its time:

```text
POST /v1/chat/completions        774 ms   http.response.status_code=200 localbase.outcome=completed
├─ auth.authenticate             0.1 ms
├─ llm.acquire                   745 ms
│  └─ llm.load                   745 ms   gen_ai.request.model=qwen3.8-27b-q4_k_m
│     ├─ runtime.stopBackend       7 ms
│     └─ runtime.launch          697 ms
└─ chat qwen3.8-27b-q4_k_m        25 ms   gen_ai.usage.output_tokens=5 gen_ai.response.time_to_first_chunk=0.02
```

- A request that waits its turn has an `llm.queue` span. Speech, transcription, image and video models have the same spans under `tts.`, `stt.`, `image.` and `video.`.
- `localbase.outcome` is `completed`, `cancelled` or `error`, and `error.type` says what kind of error. The step that failed is marked as failed. The request is too when the fault is LocalBase's: a `5xx`, or a stream that broke off after its `200`. A refusal such as a bad key or a full queue is not.
- A request with a valid W3C `traceparent` header continues the caller's trace, whoever sends it. With a `parentbased_` sampler, which is the default, the caller also decides whether that trace is kept, whatever the ratio is. A run started in the background stays in the trace of the request that started it, and a call a page makes to the API stays in the page's trace.
- Logs carry the trace and span ids.
- A model import is an `import.fetch` span in the trace of the request that started it, with its downloads and checksums.
- Health checks, status polls, page assets and database statements aren't traced.

Names follow the OpenTelemetry conventions for HTTP and generative AI where they exist. The generative AI ones are still in development and may change.

**Never exported:** prompts, output, request and response bodies, file names and contents, paths on this computer, the path of any web address, email addresses, session ids, keys and their names, tokens, passwords, cookies, HTTP headers and query strings. Model ids are exported, and an imported model's id is taken from its file name unless you choose one.

A collector that is slow, down or refusing can lose telemetry, but doesn't slow or fail a request. Stopping LocalBase waits at most five seconds for what is left to send.

## Stopping

A gateway that is told to stop refuses new work, gives running requests up to 9 seconds, and is gone within 15. The log says what happened:

| Event | Meaning |
| --- | --- |
| `gateway.stopping` | The stop has started |
| `gateway.stopped` | It finished cleanly |
| `gateway.stop-deadline` | Something was still running after 12 seconds, so every runtime was killed |
| `gateway.stop-abandoned` | The gateway hadn't finished after 13.5 seconds, so it exited with status 1. The last usage totals weren't written |
