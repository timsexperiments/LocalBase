# Connect an app

LocalBase speaks the OpenAI API, so most tools that let you change the base URL can use it. Open **Connect an app** in the web interface, or run:

```bash
local-base connect                       # the address, the model and the clients
local-base connect python                # one client's settings
local-base connect python --create-key   # the same, with a new key filled in
```

An app needs three things:

| Field | What to use |
| --- | --- |
| Base URL | `http://127.0.0.1:2273/v1` on this computer, or your public address plus `/v1` |
| API key | One made for that app. `--create-key` and the page's **Create key** allow chat and listing models, and nothing else |
| Model | An id from `GET /v1/models`. There is no default |

On the page, choose the app and its key is named after it. The page then says when the first request with that key arrives. It reads that from the [usage totals](usage.md), so you need permission to see everyone's usage, and recording must be on.

The settings go to stdout and everything else to stderr, so you can send them straight into a file. They aren't merged with what the file held:

```bash
local-base connect opencode > opencode.json
```

`--model`, `--base-url` and `--context` change what the settings say. `--name`, `--scopes` and `--expires-days` apply to a new key. `--json` returns everything as data.

## Clients

**Run** means someone ran exactly these settings against LocalBase. The rest were compared with the client's own documentation on 2026-11-02, and nobody has run them yet.

| Client | Name | Status |
| --- | --- | --- |
| curl | `curl` | Run |
| OpenAI Python SDK | `python` | Run |
| OpenAI JavaScript SDK | `javascript` | Run |
| [Vercel AI SDK](ai-sdk.md) | `ai-sdk` | Run |
| [Codex CLI](coding-agents.md#codex-cli) | `codex` | Run |
| [opencode](coding-agents.md) | `opencode` | Not run |
| Continue | `continue` | Not run |
| Cline | `cline` | Not run |
| Aider | `aider` | Not run |
| Zed | `zed` | Not run |
| goose | `goose` | Not run |
| Open WebUI | `open-webui` | Not run |

**Help check one.** If you use a client marked "not run", run `local-base connect <client> --create-key`, follow what it prints, and send a message. Then open an issue or a pull request with the client's version and what happened. If it works, the change is to set `run: true` for it in `src/connect/clients.ts`.

## What won't work

- **`/v1/completions` and Anthropic's `/v1/messages`.** LocalBase doesn't serve them.
- **Stored conversations or hosted tools in `/v1/responses`.** Send the full history each time.
- **A key used from a web page.** LocalBase refuses keys on requests from a browser, and sends no CORS headers. Run your code on a server.
- **A service that calls the address from its own servers.** It can't reach `127.0.0.1` on your computer. Cursor works this way.
- **An app in a container using `127.0.0.1`.** That is the container itself, so use an address the container can reach.
- **A web address for an image in a chat message.** Send a `data:` URL.

If you publish LocalBase through Cloudflare Access, the app also has to get past Access, with a service token or a bypass rule for `/v1/*`. LocalBase still checks the key.

## Privacy

- **`local-base connect` uses no network,** and changes nothing unless you pass `--create-key`.
- **A new key is shown once.** A file you send the settings into then holds the key in plain text, so keep it private. The key doesn't expire unless you pass `--expires-days`. Revoke it with `local-base keys revoke <keyId>`.
- **LocalBase doesn't store what an app sends.** It only [counts it](usage.md). What the app keeps is up to the app.

## Troubleshooting

| It says, or you see | What to do |
| --- | --- |
| `Unknown client "<name>"…` | Use a name from `local-base connect --list` |
| `--name only applies with --create-key` | Add `--create-key`, or leave the option off. The same goes for `--scopes` and `--expires-days` |
| `model: no chat model is installed yet.` | Run `local-base models install <id>` |
| `model: "<id>" is not an installed chat model…` | Use an id from the list it gives |
| Connection refused | Check `local-base status`. From another computer or a container, use an address it can reach |
| `401` | The key is missing or wrong, or the request came from a web page |
| `403` with `insufficient_permissions` | The key lacks the permission. Change it with `local-base keys scopes` |
| `404` with `model_not_found` | The app asks for an id that isn't there. Check `GET /v1/models` |
| `404` with `route_disabled` | The app uses a route LocalBase doesn't serve. See [what won't work](#what-wont-work) |
