# Privacy

LocalBase has **no telemetry by default**. Your prompts and outputs stay on your machine, and nothing is sent to the project.

## What it contacts

| Destination | When | What it reveals |
| --- | --- | --- |
| Hugging Face | When you install or search for a model | Your IP address and the model you asked for. Your token, if you set one |
| GitHub and the FFmpeg build hosts | When a runtime is first needed | Your IP address and which runtime |
| `raw.githubusercontent.com` | Fetching the catalog feed about once a day while running, only if you turned it on with `local-base models feed use on` | Your IP address |
| `api.github.com` | Only if you run `local-base upgrade --check`, or turn on the daily check, which is off by default | One `GET` with `Accept` and `User-Agent: local-base`, so your IP address. No version, machine ID, usage or token |
| The search service you chose, the pages its results lead to, and pages those link to | Only if you [set up web search](web-search.md), and only for chats it is turned on in and questions you have [researched](web-search.md#research-a-question) | The search words to the service. SearXNG passes them to search engines, and another service also gets your key, which ties them to your account there. Your IP address to it and to each site a page is read from, which can learn a little from which of its links is opened. Never the chat, though the words can repeat something in it |
| The [tool servers](tools.md) that people add | When someone adds or checks one, and when a chat of theirs uses it | What the model writes as a tool's inputs, which can repeat something from the chat, the secret they gave for that server, and your IP address. Never the chat itself or who they are |
| Your identity provider, or your SMTP server | Only if you configure sign-in | What sign-in needs |
| Your OTLP collector | Only if you configure it | See below |

## What OTLP export sends

Export is off until you set an endpoint. When on, it sends logs, traces and metrics to **your** collector: request timing, status codes, token counts, model IDs, the IDs of API keys, and runtime events. Prompts, responses and credentials are never exported. See [telemetry](operations.md#telemetry).

## What is stored, and where

Everything is under the data directory, `~/.local/share/local-base` by default, which is created readable by your user only (0700). **The secrets in it are encrypted, and nothing else is.** The key is kept outside it. See [where secrets live](secrets.md).

| What | Where | Notes |
| --- | --- | --- |
| Settings | `local-base.db` (0600) | Your Hugging Face token and OTLP headers, if you set them, are encrypted |
| API keys | `local-base.db` | Stored as hashes. The secret is shown once. Who made each key and who last rotated it is kept beside it, for a person their address and account at the provider, also after that person is removed |
| The search service | `local-base.db` | Its address and how it is asked. Its key is encrypted, and goes when web search is turned off or moved to another address. With a limit a day, how many searches were sent that day |
| People's own tool servers | `local-base.db` | Each server's address, tools and choices, and who signed in to add it. A secret for one is encrypted. They go when that person is removed or that key is revoked |
| Browser sign-in secrets | `ui-access.json` (0600) | Provider secrets, encrypted |
| Logs | `logs/` | Redacted, with no prompts or responses. Rotated at 10 MiB, five archives. With `--log-level debug`, they also hold what each backend prints, and a backend can print parts of a prompt, so only turn that on for a while, and look before sharing those logs. `logs/audit.jsonl` also keeps who changed what, by id, rotated the same way |
| **Usage totals** | `local-base.db` | **On by default.** Hourly counts, tokens and durations per key or person, route, model and status, kept 30 days. Never prompts, replies, IP addresses or request bodies. See [usage and activity](usage.md), which also shows how to turn it off or clear it |
| **Backups** | Where you write them, on this computer | **With a password, a backup is encrypted. Without one it isn't, and leaves your secrets out unless you ask for them.** It's written only to this computer, and nothing uploads it. Keep it private. See [backup and restore](backup.md) |
| **Detached run checkpoints** | `runs/<id>.json` (0600) | **Model output in plaintext.** Prompts aren't stored. Deleted when dismissed, or 30 minutes after the run ends |
| **Research in Chat** | `research/<id>.json` (0600) | **In plaintext:** the question, the plan, search words, addresses, notes with short quotes, and the report. Never whole pages, and never the chat, though the plan can repeat something in it. It goes a day after it ends, also when a chat has the report, so that another tab or device can still get it. It goes sooner when you choose **Delete it** or cancel its plan, when it ended with nothing to write up, or when you have more than five: first those a chat has the report of. Never in a backup |
| Custom voices | `voices/` (0700, files 0600) | The reference audio you added |
| Models and runtimes | `models/`, `bin/runtimes/` | Downloaded files |

**Dictation in Chat** sends the recording to this gateway's transcription model, with names and unusual words from your draft and the last eight messages, so it spells them right. They aren't logged or stored, and nothing in an attachment is included.

**A recording you attach in Chat** is unpacked in your browser, and its sound goes to the transcription model on your LocalBase and nowhere else. The gateway doesn't store or log it. Only the transcript is kept with the chat.

**Chat history is stored in your browser**, not on the server. If you choose to keep chats on this device, they stay there with the files you attach; of a PDF, an Office file or a recording, only its text. If you don't, or if the device has no room, the browser keeps a copy for that tab only, without the files, until you close the tab. Each person's history is kept separately. What is kept on this device stays after you sign out and comes back when you sign in, and others signing in on this browser don't see it. Web searches and their sources are kept with the chat, and so are the beginnings of what your own tools were sent and answered. It isn't encrypted, so someone with access to this browser's files could read it, and while saving is on, chat names also appear in your browser's history. **Clear saved chats on this device** in Settings removes yours, and clearing your browser's site data removes everyone's. When you delete a saved chat, the browser remembers its random id, and nothing else of it, so that another open tab can't bring it back.

**PDFs and Word, Excel and PowerPoint files are read in your browser**, in Chat and in Search. Only their text is sent to your LocalBase, with your message or to be searched. The one exception is a scanned page of a PDF you attach in Chat: when the chat's model sees pictures, a picture of the page is sent to it on your LocalBase, and only the text it reads is kept. The text includes what you may not see at first: comments, speaker notes, and hidden sheets and slides. Nothing a file links to is loaded. A password you type to open a PDF isn't sent or saved.

## Diagnostics bundles

`local-base diagnostics` creates a redacted ZIP on your machine and sends nothing. It leaves out who it came from: your root's path, your home directory wherever it's quoted, email addresses, and the names and ids of API keys. The log on your own computer keeps them. It holds hardware details, configuration shape, model names and recent log events, and never `runs/` or `research/`. Look through it before sharing it.

## Removing your data

`local-base uninstall --yes` removes the data directory, and this root's private read copies left by interrupted reads. See [uninstall](install.md#uninstall).

## If you share this gateway

People using one gateway share its models, and a model remembers its recent work to answer faster. So how quickly an answer starts, and the timing and cache figures in the response, can show someone that another person just sent the same opening text. The gateway doesn't hide this, because prompts stay cached to keep long chats fast. Don't share a gateway between people who mustn't learn anything about each other's work.

If you expose LocalBase to other people, you're responsible for their data under the laws that apply to you.
