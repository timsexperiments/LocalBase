# Threat model

What LocalBase protects, from whom, how, and what is left. To report a problem, see [SECURITY.md](../../SECURITY.md).

## What LocalBase is

A gateway on one computer, usually for one owner. It listens on loopback or behind an authenticated proxy, takes API keys and browser sign-ins, and runs model backends as the account that runs it. Backends aren't sandboxed, and they parse model files in native code.

## What it protects

| What | Why it matters |
| --- | --- |
| The account that runs it | Whoever controls what it runs controls that account |
| Keys, sessions and the [secrets in the data directory](../secrets.md) | They grant access here and at other services |
| Prompts and outputs | They're private to whoever sent them |
| Disk, memory and backend slots | A personal computer has little to spare, and other work runs on it |

## Who it defends against

| Who | What they should get |
| --- | --- |
| Anyone who can reach the port | Public routes and refusals, at little cost to the gateway |
| Someone who signs in at a provider | Nothing, unless a policy, an invitation or the provider's own permissions give it to them |
| A key or person with `inference:*` | Inference. Not this computer's network or files, and not anyone else's runs |
| A holder of `models:manage` | Models from public sources. Not arbitrary programs, and not this computer's network unless its settings allow it |
| A holder of `keys:manage` or `access:manage` | Control over what they hold themselves, and no more |
| Another account on this computer | Nothing in the data directory |
| A model file or a download source | Bounded parsing. Files checked against pins, where there are pins |

Out of scope: someone with the same account or write access to the data directory, flaws inside third-party backends, and what a model says.

## The boundaries

Tests are under `test/`.

| Boundary | How it holds | Tests |
| --- | --- | --- |
| Network to gateway | Credentials, permissions and run limits are checked before a body is read, what an anonymous request can log is limited, and connections and slow clients have limits | `gateway/server/route_matrix`, `limits`, `write_stall` |
| Caller to permission | Every route names its permission, or is on an explicit public list | `gateway/server/route_matrix`, `openapi` |
| Who hands out what | Nobody grants more than they hold | `auth/policy`, `auth/plans` |
| Provider to identity | An address belongs to the provider that vouches for it. Signing in gives nothing by itself | `auth/issuers`, `auth/signinDefaults` |
| Request to network | Downloads connect only to public addresses unless this computer allows more, checked when the connection is made. A chat message carries its media, not an address to fetch | `netguard/`, `gateway/server/remote_media` |
| Request to host | Only the command line registers a backend, and a custom backend runs only for a model someone set it on | `backends/` |
| Request to CPU and disk | Imports, GGUF headers, structured output schemas, tools' schemas and grammars have limits. Those on schemas and grammars make it harder to slow or crash an engine that others share, and [don't prevent it](#accepted-risks) | `acquire/`, `gguf/`, `structuredoutput/`, `gateway/infer/engineFields`, `gateway/infer/engineSchemas` |
| Request to other people's chats | A chat can't choose a slot, the kept prompts or the adapters of an engine that others use too. `gateway/infer/engineFields.ts` lists the engine's fields that are refused or left out | `gateway/infer/engineFields` |
| A name from outside to a file | A repository, a catalog or a backup names single files, never paths. For anything new, the rules are Windows' on every platform. A model that is already here, or in a backup, stays usable under a name that keeps to its folder on this computer. An import's names are checked when it is planned, and again before anything is written | `shared/fileName`, `acquire/`, `catalog/`, `library/oldNames`, `backup/oldNames` |
| A reply to the page that shows it | Quotes, lists and marks nest up to 32 deep, and what is deeper is plain text. A reply that can't be shown is shown as its words, and the rest of the chat stays | `web/scripts/markdown`, `browser/pages/chatJourneys` |
| Gateway to backend | A gateway accepts only a backend it started, and gives it only the environment variables it needs | `runtime/`, `childenv/` |
| Web page to backend | Each launch has a new secret that every request to the backend must carry. See [backend ports](#backend-ports) | `runtime/lifecycle` |
| A recording to the page that reads it | The browser's own decoder unpacks it, in its own process or sandbox, and the gateway only ever gets plain 16 kHz WAV of up to a minute. A file may be 500 MiB and play for 90 minutes. The browser is asked for the length first, and one it can't tell is unpacked only up to 20 MiB. The same goes for an MP3 or AAC file that seems too long, because browsers guess the length of those. But a file can lie about its length, or the guess be too short, and then the browser unpacks it whole before it is refused, which can end the tab. What was said in it is marked as a transcript for the chat model, and is only ever text | `web/scripts/recordings`, `browser/pages/recordingJourneys` |
| A PDF to the page that reads it | It is parsed in the browser, never in the gateway, by a worker that ends with the file. The worker's own policy lets it load LocalBase's scripts and reach nothing else. A file may be 50 MiB with 2,000 pages, and take 30 seconds a page and five minutes in all. What pdf.js makes of it is counted before it is made, each time: fonts' character maps and all text, which stay in memory, may come to 256 MiB; data streams unpacked to be read, 1.5 GiB in all and 128 MiB each. A picture drawn on a page is unpacked only in Chat, on a page that may be a scan, and not past 50 million pixels. At most 10 such pages go to a model as pictures. What a model reads there is marked, and is only ever text. Not counted: a picture that is used as a font or another data stream, which is unpacked, and the objects pdf.js makes as it reads the file's structure and fonts. A file made for it can still use much memory until its time is up. Scripts and links in a PDF do nothing, and its text is only ever text | `web/assets`, `web/scripts/documents`, `browser/pages/pdfJourneys` |
| A Word, Excel or PowerPoint file to the page that reads it | It is read in the browser, never in the gateway, by a worker with the same policy as the one for PDFs, that ends with the file. The time limits are the same too, and a file may be 50 MiB with 2,000 sheets or slides. The archive may name 20,000 parts. What is unpacked is counted as it comes out, whatever sizes the archive gives: 256 MiB for a part and 512 MiB in all. What is kept while the file is read, such as shared strings and styles, may come to about 256 MiB by the reader's own count, which isn't exactly what the browser uses. XML may be 256 elements deep, with 8 MiB in a tag. ZIP64, encryption, methods other than deflate, two parts of one name, parts that overlap and a DTD are refused. Bytes after the archive's end are passed over, and a backslash in a part's name counts as a slash before names are compared. XML may be in UTF-8, UTF-16 or a one-byte encoding that it names. Links, macros and embedded files do nothing, and are not opened. Its text is only ever text, though it can still tell a model what to do, as any text can | `web/assets`, `web/scripts/offices`, `browser/pages/officeJourneys` |
| A web page to the chat that reads it | See [web search](#web-search) | `websearch/`, `research/`, `gateway/server/websearch`, `gateway/server/research`, `web/scripts/chatWeb`, `browser/pages/webJourneys`, `browser/pages/researchJourneys` |
| A person's own tools to their chat, and to the network | See [people's own tools](#peoples-own-tools) | `tools/`, `gateway/server/tools`, `backup/tools`, `web/scripts/chatOwn`, `browser/pages/toolJourneys` |
| Data directory | See below | `root/secure` |

## Backend ports

Backends listen on loopback, which any web page in a browser on this computer can reach. `runtime/access.ts` makes a secret for each launch. It is never logged or saved.

| Backend | What stops a web page |
| --- | --- |
| llama-server, CrispASR | A key, passed in the environment. Only their health checks answer without it |
| whisper-server | Its routes are under a path nobody can guess. The path is on its command line, where other accounts on this computer can read it. On macOS and Linux it also requires the key |
| sd-server on Windows | It refuses other origins and host names itself |
| sd-server on macOS and Linux, tts-server | A key, passed in the environment. Nothing answers without it |
| A custom `process-openai/v1` backend | A key, if [the backend checks it](../user-catalog.md#use-your-own-backend) |

## The data directory

It decides who can sign in and what runs, so before anything in it is used:

- **It must be yours.** One that another account owns is refused, with the command that fixes it. Under `sudo`, the message says to run as the owner.
- **It is closed to others.** It becomes 0700. If others can still change it afterwards, it is refused.
- **What decides who can sign in or what runs must not be writable by others.** That covers the database, `backends.d` and similar files.

**Group-writable counts as writable by others, unless the group is provably only you.** On macOS, local accounts share the group `staff`. If LocalBase can't tell, it refuses and gives the fix: `chmod go-w <path>`. Closing a file later doesn't undo what was planted while it was open, so these are refused rather than quietly fixed.

## Powerful permissions

`models:manage`, `access:manage`, `keys:manage` and `system:manage` are for named people and specific automation. Never give them to everyone a provider accepts. For a public provider, that may be anyone with an account.

## Web search

Search results and web pages are hostile text that a model reads beside someone's chat. The danger is that a page talks the model into sending the chat away, so the limits are on what the model can send, whatever it believes.

| What a page might try | What stops or limits it |
| --- | --- |
| Have the model open an address with the chat in it | The model names a result, or a link in a page it read, by its number. The gateway opens only addresses that carry its own signature, made for that person within the last hour. It signs what a search found and what a page it read links to, and nothing else. A page's link doesn't change the address behind a result's number |
| Have the model put the chat in search words | 200 characters a search, which the gateway enforces, and 5 searches a reply, which only the page counts. "Ask me first" shows the words, and the person can change them |
| Lead the model on, from page to page | Followed links go through `netguard/` and `robots.txt` like results. They count towards the 6 pages a reply. The gateway picks up to 10 of a page's links, or 60 of a page that is mostly links, by what was asked. Their words are one line of 80 characters, without numbers in brackets like the list's own, between the same marks as the page |
| Put a link or picture in the answer | A link to an address that no search found and the model didn't open becomes plain text. Any other leads to that exact address, without anything the model added after a `#`. Web pictures aren't loaded |
| Pass itself off as the person, or as LocalBase | Page text goes to the model as a tool's result, marked as data, between lines with a random word that the page can't know |
| Reach this computer or its network | Pages go through `netguard/`, which checks the address when the connection is made, for each redirect too. Only the administrator's own search address may be private, and it may not redirect |
| Use up time or memory | A page: 2 MiB, 15 seconds, 5 redirects, 20,000 characters of text. A search: 20 seconds and 8 results. The 6 pages a reply are counted only by the page |
| Run something | Pages are turned into text by a scanner in the gateway. Nothing in them is run or loaded |

What remains:

- **The gateway doesn't count searches or pages.** The page does, for each reply. Someone with `web:search` who calls the API can make as many as they like.
- **Search words can carry something from the chat** to the search service and the engines behind it. A page can ask for that, and the limits above only make it little. With "Search by itself" nobody sees the words before they go. "Ask me first" shows them, but doesn't cover the pages the model then opens, nor the links it follows from those.
- **Which page the model opens is also a signal,** and a page chooses what it links to. Which of its links are offered depends on the question and the search words, and which one is opened depends on the model, which the page can try to talk into choosing by what the chat says. So a site can make a link for each of many subjects, up to the 500 of a page that are looked at, and learn from the one that is read: about 9 bits, a word's worth, for each link followed. A reply follows at most 5, one after another. The page counts them, not the gateway.
- **The gateway is sent the last search words and up to 300 characters of the question** with each page, to rank its links. It doesn't pass them on, log them or keep them.
- **The search service and each site see this computer's address.**
- **A model can believe a false page,** and repeat it with a source beside it. Text that a page hides with styles is read like the rest.
- **A `system:manage` holder can tell whether a private address answers,** by testing it as the search service.

### Research

A [research](../web-search.md#research-a-question) reads more pages and follows their links, with nobody watching each step. So the model that reads a page has nothing to give away.

| What a page might try | What stops or limits it |
| --- | --- |
| Have the model tell it about the chat | The request that holds a page holds only that page and the questions of the plan. No tools are offered, and only notes and link numbers are taken from the answer |
| Put orders into later steps | Only notes go on: up to 6 a page, each a short claim whose quote code finds on that page. They are marked as data, as pages are |
| Lead the reader somewhere | A link is chosen by its number among those on the page. It goes through `netguard/` and `robots.txt` like any page, at most 2 links from a search result |
| Get itself cited for what it doesn't say | Code takes brackets, addresses and source numbers out of every claim and quote before the model that writes sees them. It removes a source number the notes don't have, and a sentence with a figure that isn't in the notes it cites |
| Pass as many voices | Sites that belong together count once, and so do pages with mostly the same text. How sure the report sounds is capped by how many are left |
| Keep it going | The gateway counts searches, also those sent again, pages, pages a site and time, whatever the model says. A page or an answer made to be slow to look through is cut and read in one pass |
| Go on for somebody who may not any more | The key, or the person's permissions, are looked up again before each request to the model, each search and each page. So is whether web search is still on. What is under way then is finished |

What remains:

- **Search words come from the question, the chat's last messages and the notes,** so a page can influence what is searched for next, and those words can repeat something from the question. The person sees the plan and its first search words before they are sent, not those that follow.
- **A false claim that is really on a page passes the checks.** They show that a page says something, not that it is true.
- **The question, notes and report are on the disk in plain text** until the research is deleted.

## People's own tools

Someone with `tools:manage` names a server on the internet, and the gateway sends it requests with inputs that a model wrote. So there are two dangers: that person using the gateway to reach what they can't, and the server, whose names, descriptions and answers are hostile text, turning the model against the chat.

| What someone might try | What stops or limits it |
| --- | --- |
| Use or see another person's tools or secrets | Every read and write names the owner. A session's tools belong to who signed in, a key's to that key |
| Probe the owner's network by adding an address | Only a `system:manage` holder can add, check or call a server on a private address, which must be marked as one. Anyone else's goes only to public addresses, over https, checked when the connection is made. They get the same answer for a private address as for one that doesn't answer |
| Move a public name to a private address later | The same check, at each connection. A server that isn't marked as private never reaches one, for anybody |
| Send a request on with a redirect | None is followed |
| Get a secret | It is sent only to its server, in one header, never in an address. It is never in an answer, a log or an error, and is cut out of what the server says. Another origin needs it typed again. A key inside an address is not known to be a secret: it is shown, reported and backed up as part of the address |
| Leave a secret behind | A person's servers go when they are removed, a key's when it is revoked, and a restore doesn't bring either back. Each row keeps the provider, subject and address its owner signed in with, so this reaches whoever a removal keeps out, in the order a policy looks in. The address is brought up to date at each sign-in and whenever they open their tools. Without a policy a removal keeps nobody out, so nothing goes |
| Run a program here | There is no way to. Servers that run as a command aren't supported |
| Have the model call a tool unseen | The gateway refuses a call that isn't marked as approved unless its person always allows that tool. The page shows the whole input first, with characters that don't show spelled out |
| Have one approval run a tool twice | A call is sent again only after a 404 to a request that named a session, which means that the session was gone. Any other refusal ends it |
| Have the model write a call into its answer | A call counts only when the engine returns it as one. One found in the text is never run: Chat says what it was for, and shows it as text on request |
| Change a tool after it was allowed | What was allowed is a digest of its title, description, inputs and marks. The gateway looks again when its list is over 10 minutes old, and refuses the old version |
| Pose as another tool, or as LocalBase's own | The model sees `<server>__<tool>`, with the name the person chose. LocalBase's own have no two underscores. Titles and descriptions have hidden characters removed, and the tool's real name stands beside a title that differs |
| Instruct the model from an answer | It is marked as data like a web page, between lines with a random word. From then on in that chat, an address the model writes is text, not a link, and no picture loads |
| Use up time, memory or disk | 4 MiB an answer, 20 seconds to list and 120 to call, 20 pages, 100 tools and 512 KiB a server, 20 servers a person, 6 requests at once. Looking for the secret in an answer takes time in step with the answer's length, whatever either holds |

What remains:

- **An approval is the page's word.** The gateway can't see the person choose, so whoever holds their session or key can approve calls.
- **A secret the server disguises gets through.** It is recognised as it was sent, as JSON writes it, up to four layers of JSON deep, and as a whole number, not in base64, in pieces or otherwise rewritten.
- **Losing a role or a permission keeps the servers,** as disabling a person does. Only removing the person deletes them.
- **A tool's marks are the server's word.** One that changes things and says it only reads can be always allowed.
- **Inputs can carry something from the chat** to the server. A tool's answer can ask the model for that, and an always allowed tool then sends it without a question.
- **The gateway doesn't count calls.** The page allows 8 a reply.
- **A tool changed within the last 10 minutes** can still run under its old approval. The server could do anything behind the same description anyway.
- **A `system:manage` holder can tell whether a private address answers,** as with web search.
- **Someone who may add tools can make the gateway send POST requests** to any public https address, from its address.

## Custom voices are shared

Voices belong to the gateway, not to a key or a person. Anyone with `models:read` can list them, and anyone with `inference:speech` can speak in them. Anyone with `models:manage` can play, rename or delete any of them.

## Accepted risks

- **Whoever may chat can still slow or crash an engine that others use.** llama.cpp turns a schema or a grammar into rules before it answers anyone, and a small one within the limits can keep it busy for a long time. Give `inference:chat` to people you trust with that.
- **A flood through a tunnel can fill the connection limit,** since it all arrives from one address. Rate limit at the edge.
- **Encrypted secrets don't stop software running as the same account,** which can read the key as the gateway does. [Encryption](../secrets.md) protects copies of the data directory. A [backup](../backup.md) holds the secrets encrypted with its password, or as plain text if asked to.
- **Whoever can write the database can change who is an administrator,** and put back an older encrypted value in its own place. They can't have a tool server's secret sent to another site: it is bound to its row, its owner and the origin of its address, so it doesn't open with another.
- **Installs that share one mounted key can open each other's secrets,** if one is copied into the same place in the other.
- **Access lists on the key aren't checked on macOS and Linux,** only its owner and mode.
- **A writable parent directory can swap the whole data directory.** The checks above can't see that.
- **Some backends can be used without the gateway,** by a web page or another account on this computer. See [backend ports](#backend-ports).
- **Telemetry, sign-in providers, email and runtime downloads bypass the download guard.** They are set on this computer or need powerful permissions, and a collector or provider on the local network is normal.
- **A configured proxy resolves names,** so a public name that points at a private address gets through it, for downloads, pages in web search and tool servers.
- **With `--allow-private-imports` on,** a `models:manage` holder can tell open ports from closed ones.
- **A permission nobody holds can't come back through the API,** which is also why a new version's permissions reach no role by themselves. Use `local-base access policy grant` on the computer itself. Admin only says which permissions are newer than a role (`auth/roleAge.ts`). The one exception is `web:search`, which older roles that hold everything from before it get when search is first set up. For a role saved before LocalBase noted these, a limit that left out only later permissions looks like age, as does removing one from a full role on such a version after going back, so the command could undo it. It names what it adds, and is audited.
- **A default role covers every sign-in provider,** not only one.
- **Another process could answer for a backend** if it takes the port just before the backend starts and neither `lsof` nor `ss` is available to notice.
- **Backend output at debug level** goes to the logs, diagnostics bundles and OTLP. It's off by default, and credentials and URL queries are removed. Not every backend was tested for prompts in its output.
- **Backends share a prompt cache across keys,** so timing might show that someone already sent a long prefix.
- **One key can fill the inference queue.**

## Not tested

A real tunnel in front of the gateway, a full disk, a second real account on macOS, and the insides of third-party backends. Sign-in tests use a fake provider.
