# Architecture

LocalBase is one executable, built from TypeScript with [Effect](https://effect.website) and Bun. It holds the HTTP gateway, the web interface and the CLI. Each model runs in a separate backend process, such as `llama-server`, and the gateway forwards requests to it on loopback.

The code is in [`src/`](../src/), and paths below are relative to it unless they say otherwise. What the executable carries, such as the catalog and the web templates, is in `assets/`.

## Life of a request

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant Q as Queue and memory
    participant B as Backend process
    C->>G: POST /v1/chat/completions
    G->>G: Match the route, identify the caller, check the permission
    G->>G: Read and validate the body
    G->>Q: Ask for the model
    Note over Q: Wait in line (429 if full or too slow)
    Note over Q: Switch model if needed, check memory (503 or 422 if refused)
    Q->>B: Start it and wait until it is ready, if it isn't running
    Q-->>G: Lease
    G->>B: Forward the request
    B-->>C: Response, streamed as it arrives
    G->>Q: Release the lease when the body ends
```

1. `gateway/server.ts` accepts connections, and `gateway/pipeline.ts` runs what every request goes through: the route table, sign-in, limits, logging and usage counts.
2. `gateway/table.ts` lists every route with its methods, its permission and what the browser may call. `gateway/handlers.ts` binds each one to a handler.
3. The handlers are in `gateway/infer/` (the OpenAI-compatible routes), `gateway/runs/` (generation that carries on after a page is closed), `gateway/admin/` (`/_localbase`) and `gateway/browser/` (sign-in).

## Startup and shutdown

`cmd/serve.ts` reads the options and calls `gatewayrun/`. That takes the lock on the data directory, checks that its files are private, stops backends an earlier gateway left behind, opens the store, builds the runtimes and starts listening. No model is loaded until a request needs it.

A stop drains requests for up to 9 seconds, kills whatever is left at 12 and exits by 13.5, inside the 15 seconds a service manager allows. See `gatewayrun/shutdown.ts`.

## Runtimes and queueing

There is one active model for each type: chat (which includes embeddings and decisions), transcription, speech, image and video.

- `runtime/supervisor.ts` is the lifecycle they share: queueing, launch, readiness, switching, crash recovery, eviction and unloading. `runtime/llm.ts` configures it for llama-server, which can serve several requests at once, and `runtime/service.ts` for the others, which serve one at a time. Work of LocalBase's own on a loaded model runs in the supervisor's spare time: once nothing has been asked for a while, outside the queue, and ended by the next request. `runtime/toolCheck.ts` uses it to find out whether a model really calls tools, but only while it estimates that the conversations the engine holds fit in its prompt cache, and `model_tool_checks` keeps the result for each file, chat template and engine.
- `runtime/waitqueue.ts` is the queue for each type. It is first in, first out, even when requests name different models, so a model switch waits for the requests ahead of it.
- `runtime/llmPlan.ts` and `runtime/plan.ts` turn a model, a backend and the machine into a launch plan: arguments, context size, slots and memory demand.
- `runtime/binaries.ts` downloads the pinned runtime packages. `runtime/process.ts` starts and watches a process, and `runtime/survivors.ts` finds ones left behind.
- `backends/` holds the backend definitions, built in (`assets/backends`) or added by the user, and picks one for each model.
- `video/` keeps video jobs, which are accepted first and run later.

## Memory admission

Before a backend starts, `memory/controller.ts` reserves its demand against the memory that is free, less a reserve for the system. A model that can never fit is refused with 422, and one that doesn't fit now with 503.

- `memory/host.ts` reads the machine. `memory/gpupool.ts` covers a discrete GPU, and `placement/` decides how to split a model between it and the CPU. `runtime/gpuPin.ts` holds the backend to that GPU.
- The demand is a checked-in measurement, one from the catalog feed, or an estimate (`memory/estimate.ts`), in that order. A higher peak seen on this machine raises it. See [memory calibration](memory-calibration.md).
- `runtime/recovery.ts` stops idle runtimes to make room. `runtime/pressure.ts` watches free memory every 2 seconds and stops runtimes when it runs short.

See [the memory reserve](internals/memory-reserve.md) for the figures and the open question about the default.

## Models and the catalog

`catalog/` builds one catalog from three layers, each overriding the one before:

1. built-in entries, from `assets/catalog`;
2. the published feed, [`catalog/feed-v2.json`](../catalog/feed-v2.json), only when the user turns it on;
3. the user's files in `<root>/catalog.d/`.

`hub/` searches Hugging Face and turns a repository into an entry. `acquire/` resolves and downloads files from any source, and `install/` installs a catalog entry with its checksums. Imported models are kept in the store rather than the catalog, in the form `models/` defines. `library/` holds the operations on all of them: install, import, select, place, unload and remove. See [imports and backend selection](internals/model-import-and-backend-selection.md).

## Store and data directory

`store/` is SQLite. The schema is in `store/schema.ts`, and a change appends to `MIGRATIONS`. A database another program or an unsupported version made is refused and left as it was.

`secrets/` encrypts stored secrets with AES-256-GCM. Each stored value names its key and is bound to where it belongs (`envelope.ts`), so one can't be moved to another place, and a later version can change the key while old values still open. `vault.ts` alone decides which key is used and whether one may be made. A saved secret goes in `store/secrets.ts` if it is a column, or `secrets/files.ts` if it is in a JSON file.

`root/` owns the data directory: its marker, lock, permissions and paths. `conf/` turns saved settings, environment variables and flags into the configuration in force, and reads and writes the [declarative file](declarative-config.md). `backup/` copies settings out and restores them.

## Identity and permissions

`websearch/` asks the search service an administrator chose (`chosen.ts`), which is a SearXNG (`searxng.ts`) or another described by a few names (`other.ts`, with ready-filled ones in `known.ts`), reads pages as text, and picks the links of a page that have to do with a question (`links.ts`), for Chat and for research. The browser runs the tool loop (`chat-web.js`), and the gateway makes every request to the web.

`research/` answers a harder question over many searches and pages, and runs in the gateway, so that it goes on without a page. `loop.ts` goes round: search, choose pages, take notes, look for gaps. It reads while searches wait for their turn or rest after a refusal. Each request to the model has one small job (`steps.ts`, `report.ts`) and asks for JSON, with a looser form for engines without schemas (`ask.ts`). A page's text is only ever in the request that takes notes from it. Code, not the model, decides what counts: `checks.ts` finds each quote on its page, and each number and source of the report in the notes. A last request for each piece looks for what its notes contradict, since a small model turns comparisons round as it writes. `limits.ts` says how far one may go. `gateway/research.ts` keeps whose each is, spaces out searches and hands it the search service that Chat uses too (`websearch/service.ts`: words in, results or a refusal out), and asks the model through the ordinary route, as that person. In the browser, `chat-research.js` only shows how it stands.

What a reply did besides writing is drawn by `chat-steps.js`: searches, pages, a person's own tools, and pictures, speech and video. Its `patch()` draws a changed reply over the one on the page, so what is open or focused stays so. `chat-markup.js` finds tool calls that a model wrote as text, in the forms of the chat templates of current models: only a known opening, a tool's name and its arguments together count, whatever the words around them say, and text that is unclear stays. `chat-reply.js` says what the model tried. A call counts only when the engine returns it as one: nothing found in text is ever run.

`chat-context.js` sets how long a reply may get: the room left in the context, with at most half of it for thinking. A reply that ends for want of room is marked `cut`. "Continue" sends it again as the last message with `continue_final_message`, so the engine goes on from its last token, and the longer reply then replaces it. A tool call that was cut off is never run. The switch for thinking sends `enable_thinking`, and shows only for a model whose chat template reads it.

`tools/` is the client for the tool servers people add for their own chats, over the Model Context Protocol. `gateway/tools.ts` keeps them, checks who may use which, and refuses a call that its person hasn't allowed. In the browser, `chat-own.js` offers them to the model.

`auth/` covers API keys, browser sessions, OpenID Connect, Cloudflare Access, magic links, the local sign-in link and the policy that maps people to roles. Permissions are listed in `auth/auth.ts`. `audit/` records who changed what. The [threat model](internals/threat-model.md) says what this defends against.

## Web interface

The server renders the pages. `web/` holds a module for each page, and the templates, styles, scripts and fonts are in `assets/web`. Pages use htmx and small JavaScript modules, with no bundler. The few libraries they need are copied into `assets/web/static/vendor`, and `PINS` there has each file's source and checksum. A page calls the API through `/app/api`, which allows only what the route table marks for the browser and checks a CSRF token on every change. See [UI components](internals/ui-components.md).

`documents.js` turns a document into text in the browser, for Chat and Search. It holds the limits, progress, page marks and messages, and loads a reader for the kind of file. `document-worker.js` starts a worker for each file, fetched when somebody chooses one. The page gets a section's text and what to say about it, and only up to the limit.

`document-pdf-worker.js` runs all of pdf.js. `scripts/vendor-pdfjs.ts` copies pdf.js in, with a few small changes that count what it makes out of a file before it makes it, and that tell how much of a page is pictures while its text is read. For a scanned page it draws a picture, which `read-picture.js` has a chat model that sees write out. That happens once, when the file is attached: a chat then holds text and no pictures, which a small context has room for. pdf.js's decoders for scans are in a folder of their own in `vendor`, as JavaScript, because the worker's policy doesn't allow WebAssembly.

`read-recording.js` turns a recording into text, for Chat. The browser decodes the file, and the parts go to `/v1/audio/transcriptions`, cut at quiet places. Whisper's times can be wrong next to a long pause, because the voice detector takes pauses out before it listens. So a segment that lasts far longer than its words is heard again with the recording cut in that pause. The new hearing may not cost words: if it lacks some, the fuller one of the two is kept, and marked as uncertain. What doesn't fit in the chat's context is left out, and said.

`document-office-worker.js` reads Word, Excel and PowerPoint files, without a library. `office-zip.js` reads the archive and unpacks its parts with the browser's `DecompressionStream`, `office-xml.js` reads XML as it is unpacked, and `office-word.js`, `office-excel.js` and `office-powerpoint.js` make text of it, with `office-marks.js` for raised text, symbols and equations. The parts are never whole in memory, so a sheet of 100 MB needs little. Workers have no `DOMParser`, and on the page it would stop the page while it read.

## Telemetry

An operation named with `Effect.fn("area.operation")` becomes a trace span, so name only the work an operator looks for in a trace, and use `Effect.fnUntraced` for the rest. `obs/` turns log calls into redacted events in `logs/events.jsonl`, keeps the metrics behind `GET /metrics`, and exports traces, logs and metrics when an OTLP endpoint is set. Only the gateway exports, so code that only commands run needs no span. `usage/` keeps hourly counts in the store and never exports them.

Prompts, replies, request bodies and credentials must not reach a log, a span or a metric. The handler redacts attributes whose names suggest them, but don't rely on that.

## Service, upgrade and CLI

`service/` writes and manages the launchd, systemd or Task Scheduler entry. `upgrade/` verifies and installs a signed release. `windows/` holds what only Windows needs. `cmd/` has one file for each group of commands, and `cli/` parses arguments and prints results.

## Where to add things

| To add | Do this |
| --- | --- |
| An API route | Add it to `gateway/table.ts` with its permission, bind it in `gateway/handlers.ts`, and describe it in `assets/openapi.json`. Then run `bun scripts/openapi-docs.ts` |
| A command | Add it in `cmd/` and list it in `cmd/app.ts`. Put the work in its domain directory, so the API and the pages can share it |
| A setting | Add it in `conf/`, and to `store/schema.ts` if it is saved. If it is a secret, see `secrets/` above |
| An environment variable | Define it in `conf/environment.ts`, then run `bun scripts/environment-docs.ts`. Nothing else reads `process.env` |
| A built-in model | See [add a model to the catalog](../CONTRIBUTING.md#add-a-model-to-the-catalog) |
| A page | Add a module in `web/`, a template in `assets/web/templates`, and register it in `web/ui.ts` |
| A database change | Append a migration in `store/schema.ts`. Never edit one that has been released |
| A helper two directories need | `shared/` |

Tests mirror this layout in `test/`. They use temporary data directories and a fake backend (`test/support`), so they need no models. `test/browser` drives a real browser.
