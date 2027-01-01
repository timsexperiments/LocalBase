# Changelog

Notable changes to LocalBase are documented here. This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses [Semantic Versioning](https://semver.org/).

See the [versioning policy](docs/versioning.md) for what is stable before 1.0.

## [Unreleased]

### Added

- **Chat keeps every chat, and the files in them.** With "Keep chats on this device" on, there is no limit of 30 any more, chats are listed by when you last used them, and attached files are there after a reload. Chats saved before move over by themselves. Two tabs can use one chat, and neither undoes what the other did. When the device is full, Chat says so and keeps your messages in the tab until you close it.
- **Replies and messages keep their versions.** "Try again" adds another answer beside the one there is, and any of your messages can be edited. Step through the versions with the arrows. A retry that fails leaves the old reply.
- **You can use another chat while a reply arrives.** The reply goes on, a dot marks its chat, and it is there when you return, up to three at a time.
- **Paste or drop files** into Chat.
- **Chat and Search read PDFs.** The text is taken out in your browser, page by page, so an answer can name a page and Search says which page a passage is on. Protected PDFs ask for their password. LocalBase says which pages have no readable text, such as scans, when a form has ticked boxes, which it doesn't read, when something typed into a form may be missing, and when a PDF has more text than fits.
- **Chat reads scanned PDF pages** with a model that sees pictures, up to 10 in a file. LocalBase says which pages a model read, because it can get words and numbers wrong, and names a model that can when the chat's model can't. A page with a large picture that wasn't read is always named, also in Search. See [scanned pages](docs/documents.md#scanned-pages).
- **Chat and Search read Word, Excel and PowerPoint files** (.docx, .xlsx and .pptx, and .docm, .xlsm and .pptm without their macros), also in your browser. Headings, lists and tables keep their shape, cells keep their place, and Search says which sheet or slide a passage is on. Raised text and equations are written so that they can't be read as another number, or left out with a note. Pictures, and the words in charts and diagrams, aren't read. See [documents in Chat and Search](docs/documents.md).
- **Attach a recording in Chat and ask about it.** Your transcription model writes it out once, with times, so an answer can say when something was said, and it works with every chat model. MP3, M4A, WAV, OGG, FLAC, WebM and the sound of MP4 videos, up to 90 minutes. LocalBase says at the start how much fits, and that a transcript holds only words: not who says them, nor tone or music. See [recordings](docs/documents.md#recordings).
- **One file that can't be read no longer costs the others.** Choose several in Chat, and those that can be read are attached. LocalBase names the rest, with the reasons.
- **Instructions:** tell the model how to answer, for one chat or for every chat, under Chat settings.
- **Think before answering:** a switch in Chat's model list, for models that can answer either way. It is remembered with the chat and off until you turn it on. Thinking can help a small model with sums and puzzles, but takes several times as long.
- **Export a chat as Markdown**, and back up or restore every chat in Settings.
- **Chat offers to keep chats on this device** once, after a first reply. It stays off unless you choose it.
- **Chat can search the web,** through a SearXNG of your own. It is off until an administrator enters its address in Settings, or with `local-base configure --web-search`, and off in each chat until you turn it on. The model searches by itself, or shows you the words first. Answers have numbered links and a list of sources. LocalBase makes the requests, without cookies or its name, and logs no searches. Page text is treated as untrusted. See [web search](docs/web-search.md).
- **Web search can use another search service than SearXNG,** such as a paid one or a program of your own. Kagi and Marginalia are filled in already. For others, one test works out where the results are. Its key is encrypted and goes only to that service, and a limit a day keeps costs in hand. SearXNG stays the recommended choice, and its settings stay as they are. In Settings, with `local-base web-search`, or over `/_localbase/web-search`, whose answers now also name the `service` and the first results. See [another search service](docs/web-search.md#use-another-search-service).
- **Chat can go from one page to the next.** Each page the model reads in a web search comes with a short list of its links that have to do with your question. The model can open one, and that page brings its own. Steps show how a page was reached. "Ask me first" covers the searches, not the pages and links opened after. Over the API, `/_localbase/web-search/page` takes `about` and answers with `links` and `list`.
- **Chat can research a question.** Choose the globe, then **Research my next message**. You look over a plan, then it searches, reads and follows up for up to 35 minutes, and writes a report that compares its sources and says how sure it is and what it couldn't find. It goes on when you close the page. LocalBase checks every quote, source number and figure against the pages it read. It needs web search and the `web:search` permission. Over the API: `/_localbase/research`. See [research](docs/web-search.md#research-a-question).
- **Chat shows what a reply did in one line,** such as "Searched 2 times, read 3 pages", which opens to each step. Searches, pages, your own tools, pictures, speech and video all look the same, and say for how long they have been at work.
- **Chat explains a tool call that a model wrote as text,** instead of showing its code. It says what the model tried and why nothing happened, and when web search is off, one button turns it on and tries again. Chats you already have show this too. Such text is never run.
- **Add your own tools to Chat,** from servers that speak the Model Context Protocol. The new Tools page adds a server by its address, and a chat uses only the tools you turn on. The model asks before each use and shows what it sends, unless you always allow that tool. Your tools are yours alone. Servers on your own network need `system:manage`, and LocalBase never runs a program for a tool. See [your own tools](docs/tools.md).
- **A `tools:manage` permission** says who may add tools. Roles you already have don't get it by themselves, an administrator's included: `local-base access policy grant <role> --permissions tools:manage` adds it. Over the API: `/_localbase/tools`.
- **Chat always shows the globe.** Once a model is installed, it says why the model can't search and what to do: set it up, ask whoever runs LocalBase, or choose a model that can.
- **Roles from an older version can get newer permissions.** Admin and `local-base access policy show` list what a role lacks because it is older, and `local-base access policy grant <role>` adds it, on the computer that runs LocalBase. Setting up web search says when no role may use it, and how to change that.
- **A `web:search` permission** says who may search. Over the API: `/_localbase/web-search`, `/_localbase/web-search/query` and `/_localbase/web-search/page`.
- **Find a chat, page or model** with Cmd+K, or Ctrl+K on Windows and Linux. "?" lists the shortcuts: Esc stops a reply, and the up arrow in an empty box edits your last message.
- **Pin a chat** to the top of the list, and **continue in a new chat** from any reply.
- **Chat's model list says more:** which models read images or use tools, and whether each fits in memory now.
- **LocalBase finds out by trying whether a model uses tools.** What a model's file says can be wrong either way. After a model is first loaded and has been left alone for 20 seconds, LocalBase asks it to call a tool that does nothing. Its page then says "Uses tools" or "Can't use tools", and "Tested on this computer". A message from anyone ends the try at once, and it isn't counted as use. A tool call in a real chat settles it too. See [which models use tools](docs/tools.md#which-models-use-tools).
- **Dictation in Chat gets names right.** The transcription model is told the names and unusual words in your draft and recent messages. They go nowhere else.
- **Qwen3.5 4B Vision** in the catalog: a small chat model that also reads pictures. It asks for 5 GiB of memory, so a Mac with 16 GB can run it. If you have Qwen3.5 4B, only the 367 MB for pictures is downloaded, also while that one is in use. The two share the rest. Without either, the web setup and `local-base models recommend` suggest this one.
- **Models that read pictures say so** in the web interface: when you choose one, in Get models and in your library.
- **A model's download is what is still to come.** Get models, a model's page and `downloadBytes` in `GET /_localbase/model-management` leave out files that are already here, and so does the check for free space. An install's `totalBytes` leaves out complete files.
- **Whisper Large V3 Turbo (compact)** in the catalog, now the best transcription model for most computers. It is a third of the size of the full one.
- **Models and Transcribe say when your transcription model has left the catalog** and more accurate ones are available. Nothing is switched for you.
- **A seed for videos:** `POST /v1/videos` takes a `seed`, and the AI SDK adapter passes it on. Without one, the model's own seed is used, as before.
- **Edit your own picture:** "Edit a picture" on Image takes a PNG, JPEG or WebP, when a model here can edit. The page scales it down, turns it upright and leaves out where it was taken before it reaches LocalBase.
- **"Animate" on a picture** starts a video from it. On Video, the starting picture is out of "More" and shown above the prompt.
- **Correct a transcript** line by line before copying or exporting it. Text, SRT and VTT have the corrections.
- **"Words to expect" on Transcribe** tells the model names and terms, so it spells them right more often.
- **Transcribe has every language Whisper takes,** with a field to find one by its English or own name.
- **Playback speed** of 1×, 1.5× or 2× for transcripts and speech. Saved files stay at normal speed. A transcript marks the line being played.
- **Recording a voice** shows the time and a level, stops at 30 seconds, and offers a few lines to read aloud.
- **Transcription on Linux without a GPU or a Vulkan driver,** on x86-64 and ARM64.
- **Images and Qwen3 speech on Debian 12 and Ubuntu 22.04,** with a Vulkan driver.
- **Remove a model from its page.** The button says how much space that frees, and what else changes. LocalBase deletes only its own files: a file you imported stays where it was. Over the API it is `POST /_localbase/model-management` with `"action": "remove"`.
- **Cancel a download, resume it or discard it,** on Models and on the model's page. Models shows a running download at the top.
- **A model's page opens it where you use it:** "Chat", "Open in Image" and so on, with that model chosen. Backend, placement and files are under "Advanced".
- **API keys show when they were made, when they expire and their last counted use,** from the hourly usage totals. Over the API, each group of `GET /_localbase/usage` has `lastHour`.
- **Connect an app names the key after the app,** and says when its first request arrives.
- **Usage shows requests over time** as a small chart, with the same figures as a table.
- **Make default** on the page of a speech, transcription, image or video model.
- **Settings has the context size,** for all chat models: automatic, or fixed. It was on each model's page before, though it always changed every model. Over the API it is `PUT /_localbase/context-size`.
- **Search in Studio** takes several text files at once, and "Show in text" opens a passage where it stands in its file.
- **Hugging Face results can be sorted by the latest change.** Over the API: `"sort": "updated"` in a `search` for `POST /_localbase/model-discovery`.
- **Sign one person out everywhere,** with "Sign out everywhere" in Admin or `local-base access users sign-out`. Over the API: `sign-out-user` on `/_localbase/access-management`.
- **API keys say who made them** and who last rotated them, from now on. Only people who may see who has access are shown an address. Over the API: `createdBy` and `rotatedBy`.
- **Removing someone names the API keys they leave.** Keys keep working when the person who made them is removed. The command and Admin now say so, and list that person's keys with a way to revoke each. See [when someone leaves](docs/authentication.md#when-someone-leaves).

### Security

- **Stored secrets are encrypted,** so a copy of the database no longer gives them away: the Hugging Face token, OTLP headers, tool servers' secrets, sign-in client secrets, the SMTP password and download headers. It is automatic, and the key is a private file outside the data directory. It doesn't protect against software running as your account. A container needs [a folder for the key](docs/secrets.md#in-a-container).
- **Backups can have a password.** `local-base backup` asks for one, and then encrypts the whole file with your secrets in it, so that it restores on another computer. A forgotten password can't be recovered. For scripts there is `--password-file`. See [backup](docs/backup.md).
- **`local-base secrets status` and `secrets forget`** say which stored secrets can't be read, and clear them if the key is lost.
- **The image and speech backends require a key on macOS and Linux.** Before, a web page open on the same computer could use them.
- **Names of files in a model you import are checked before anything is downloaded,** with the same rules on Windows, macOS and Linux. New catalog entries follow them too, and models you already have keep working. An import also leaves out more kinds of scripts and shortcuts.
- **llama.cpp's own fields in a chat request have limits.** `json_schema`, the schemas of tools and `grammar` have a size and a depth, and `n_predict` follows the rules of `max_tokens`. `lora` is refused, and the choice of a slot or its cache is left out. Sampling options work as before. See the [API guide](docs/api.md#llamacpps-own-options).
- **Inviting a removed person's address again starts over.** An old session or an account linked before no longer gets the new roles: only a sign-in the new invitation names does. Removing or disabling someone now ends their sessions. This version also cleans up after earlier invitations of this kind, and everyone who signs in through a provider or an email link has to sign in once more. Someone with two accounts at one provider may find the older one unlinked. It is linked again when they sign in with the address they were invited by. If that account's address has changed since, invite the new address.
- **Addresses are compared by their exact letters,** apart from capitals from A to Z. Some special letters counted as the ordinary letter they resemble. Older versions also stored an accented capital as a small letter, so `Éva@example.com` became `éva@example.com`. If the provider sends the capital, enter that address again in its binding, or remove the invitation and invite it again.
- **A restore's report names everyone's address,** also of people who have signed in before, since another account can use it. Someone removed and invited again since the backup stays as this root has them.

### Changed

- **"Fits" now means that a model can load.** The Models page, Get models, `models show`, `models catalog` and `models recommend` go by the same memory limits as a load: a Mac's GPU limit, which it reports itself once the llama.cpp runtime is installed, and the memory kept for the computer. A model that is always refused says "Never loads here". One that needs nearly all memory free, or more than an NVIDIA GPU's memory, says "Unlikely to load", and Get models and first run ask before they download one. For a model you haven't downloaded, the figure can be a guess from its size. In the API, `headroomGb` is now `freeMemoryNeededGb`, `/v1/models` has `free_memory_needed_gb`, `fit` in the model details has `exceedsGpu`, and there is a new verdict, `unlikely`. "Install LocalBase recipe" asks first when the model may not load, and `models catalog`, `models recommend`, `models add --dry-run` and `models search --preview` go by your saved memory reserve and context.
- **On Linux with an NVIDIA GPU but without NVIDIA's Vulkan driver, chat, embedding and transcription models run on the CPU.** They were refused before. The log and `local-base doctor` say which driver to install, and so does `local-base models placement <id>` for a chat model. Restart LocalBase after installing it.
- **On Linux with an NVIDIA GPU, LocalBase asks ggml not to use card memory that the processor can write to directly.** NVIDIA's driver refused some of it on the one computer we tried and filled the kernel log with errors. Loading a model may take a little longer. With the setting put in by hand, one small picture on that computer brought no such errors, but why isn't known. LocalBase setting it by itself hasn't been tried on a card yet. To go back, put `GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM=0` before `local-base serve`, or, if it runs as a service, before any command that starts or restarts the service, such as `local-base restart`. See [card memory](docs/internals/native-runtimes.md#card-memory-on-nvidia-and-linux).
- **A backup without a password leaves your secrets out.** It held them as plain text before. If you run backups on a schedule, add `--password-file <file>`, or they no longer hold your secrets. `--unencrypted-secrets` gives what you had. Backups you already have still restore.
- **Back up before you upgrade: the database changes with this version,** which keeps people's tool servers in it and encrypts its secrets. `local-base upgrade rollback` can't undo that, although the upgrade says it goes back. An older LocalBase refuses the changed database, so going back means [restoring a backup](docs/upgrade.md#after-a-database-change) made before.
- **Transcription API:** a recording with no speech gives empty text. `verbose_json` no longer has `language_probabilities`, has `detected_language` only with `language=auto`, and has `words` in its segments only when you ask for word times. `prompt` is ignored with word times, or with your own `whisper-server` if it can't detect speech.
- **Get models has one search box.** It finds tested models as you type, and asks Hugging Face when you send the search. It also takes a link or a name such as `owner/model`. Results are short rows that open to their files.
- **Pages say whether a model fits in the same three ways,** by the memory free now: "Fits now", "Close other apps first" and "Too big". Hugging Face results used the computer's total memory before. They are estimates, and count the memory of a separate GPU.
- **Admin lists people and roles,** and each opens to be changed. Invite is at the top. Sign-in and email show their state with "Edit", and the policy as JSON is under "Advanced". Permissions are in plain words beside their codes, with the same starting points as Connect an app.
- **Import a model asks for the source first.** The rest is under "More options", and what the model does is asked only when the source doesn't say.
- **Chat is quieter.** On a phone the memory strip is one line until a model loads or memory is short. A reply's actions are small icons, and "Compact now" is in the chat's menu.
- **In Chat's sidebar, New chat and your chats come first.** My voices, Connect an app and Settings are at the bottom of every page's sidebar.
- **A chat's temperature, length and media settings stay with that chat**, not only until the page reloads.
- **A model loads smaller or slower before it is refused.** When memory is short, a chat model gives up its prompt cache, then some of its context. On a Mac it may then take part of the memory kept for the computer, as long as macOS reports no pressure. Chat says when that happened. See [the memory reserve](docs/memory-reserve-guide.md#when-memory-is-short).
- **Stable Diffusion 1.5 models make pictures up to 512 × 768,** the size they are made for. This includes DreamShaper 8 LCM, and models you add or import. LocalBase tells them by the file itself, because many pages don't name the family, or name another file's. A 1024 × 1024 picture took more than twice the memory LocalBase had planned, up to 10 GB on an NVIDIA GPU, and could fail. Chat and Studio offer only the sizes a model makes. The API refuses others with a 400 that names them, and `GET /_localbase/models` lists them under `catalog.capabilities.sizes`.
- **An imported picture model is planned like the catalog model of its family.** It counted for its file and 1 GB before, about half of what a Stable Diffusion XL file takes to make a picture. One of an unknown family is planned with the most that any family needs, and what LocalBase sees it use now counts too. A model you add from Hugging Face gets its family from the file itself once that is downloaded, also when it was guessed before. When the file names no family that LocalBase knows, the model is planned as unknown, with a higher memory figure, even if its entry says Stable Diffusion 1.x.
- **An edit without a `size` is no larger than the model's largest size.** A bigger picture is scaled down to the closest shape the model can make, which can trim a little from its edges. Before, the edit was as large as the picture sent, up to 2048 × 2048, which took more memory than planned.
- **On a Mac, a model that was loaded before no longer counts for too little memory.** After its first use, a chat model could be planned up to 2 GB too low, and then take the memory kept for the computer. What LocalBase sees a model use now only raises its figure, and includes the GPU's part. Image models are planned with up to 0.5 GB more, which is what their first picture needs.
- **On a Mac, a large idle image or video model no longer uses up the computer's memory when it runs again.** Another model could load beside it and leave too little for its next picture. LocalBase now counts that in, and stops the idle model or loads the other one smaller.
- **Downloads are named after what they hold:** a picture after its prompt, a transcript after its recording, in place of `image.png` and `transcript.txt`.

### Fixed

- **A reply isn't lost when its file can't be read for a moment.** After a restart, LocalBase deleted the file of a finished reply that it couldn't read. It now keeps the file, says so in its log, and reads it again the next time it starts. The file still goes once it is 30 minutes old.
- **Earlier pictures stay in the Studio when you make many more.** After about 48 more, the first ones were broken. LocalBase now fetches them again for as long as it has them, which is 30 minutes, and otherwise says that they are no longer available. They never push out speech or recordings, which can't be fetched again. Pictures you remove are deleted at once.
- **A Studio result that can't be loaded for a moment is no longer said to be gone.** It says that it couldn't be loaded, and "Try again" asks for it once more.
- **LocalBase says why it downloads a model again.** A model file that failed its check was deleted and downloaded again without a word. LocalBase now reads it a second time first, and names what is wrong if it must be replaced. If the two reads differ, it keeps the file and says that this can be a sign of faulty hardware. A file that can't be read or checked is kept, and the install fails with the new reason [`check_failed`](docs/install-failures.md). Over the API: `note` on a model's `operation`.
- **Qwen3 speech works on Linux with an NVIDIA GPU.** Its engine crashed at the first request. LocalBase downloads the new one, `tts-server-v0.0.3`, when Qwen3 speech is next used, which needs internet: 4 MB on a Mac, 19 MB on Linux. A build from the same source was tried on [one such computer](docs/platforms.md#linux-with-an-nvidia-gpu).
- **A chat model that was loaded smaller is restarted for nothing much less often.** When LocalBase tried to go back to the usual load, it could stop the model, find too little memory and load the smaller one again. The next reply could then take twice as long. It now goes by what the model took when it loaded, and after a try that failed it waits until more is free, or for an hour or longer.
- **Chat works with more parallel requests asked for than the context has room for.** With `--parallel 4` and a context of 4,096 tokens, no chat model loaded, while its page said "Fits". Each request needs at least 2,048 tokens, so LocalBase now runs fewer at once, two in this case. `configure` says so, and so does the log.
- **A command that is killed no longer blocks LocalBase.** Killed at the wrong moment, it left a lock that nobody owned, and every later command and the gateway gave up with "another LocalBase operation is still active". Nor does it matter any more, after a crash or a power cut, that another program has the old gateway's process id: `serve`, `start`, `stop` and `restart` work. The operating system now holds the lock and ends it with the process. Two gateways in containers that share a data directory see each other too. While a gateway or command of an older version still runs on it, a new one refuses and says what to stop.
- **Stopping the service waits long enough.** `local-base stop` gave up after 10 seconds, although the gateway may take 15 and a busy computer longer. It now waits 45, and if it still fails, it says whether the service and its gateway run. Starting, stopping and restarting say every 15 seconds that they are still waiting.
- **Models you add can use tools.** Chat said that none of them could, so they never searched the web or made pictures. Their tool use, reasoning and what they can be shown now come from the file's chat template and from the engine, also for models added before. Where neither says, LocalBase says it isn't known instead of refusing. Over the API, imported models in `GET /_localbase/models` gain `toolCalling`, `capabilities` and `inputModalities`, those in `GET /v1/models` gain `capabilities`, and a request with tools is refused only for a model known not to use them.
- **A quick click on a form can no longer put what you typed in the page's address.** Pressing a button in the instant before a page was ready, or just after an answer, could send a form the plain way, and with it a Hugging Face token or a password.
- **Chat stays still while you type on an iPhone.** The message box could jump to the top of the screen and back on every key. In Decisions, the question could scroll out of view, and the bar with Decide could sit in the middle of the page instead of above the keyboard. Boxes that grow with their text no longer move what is around them.
- **A chat that had a file works after a reload.** If the file wasn't kept, Chat sends your words and says that the model can't see the file.
- **Turning off saved chats asks first**, because it removes them.
- **Silence no longer becomes words.** Transcripts of silence or noise had "[BLANK_AUDIO]" or made-up words such as "Thank you." Pages now say that no speech was heard. Very quiet or whispered words can be missed, and music or an alert sound can still leave a stray word.
- **Subtitle times start where the speech does,** not in the silence before it, and long words are no longer split in two.
- **Recordings are clearer to the transcription model.** Turning them into 16 kHz audio in the browser folded high sounds back in as noise.
- **On Linux, a model starts again right after it stops or LocalBase restarts.** For about a minute it could say its port was in use.
- **A request right after an engine crashed starts the engine again.** It could be sent to the engine that was just ending and fail too, above all when it was already waiting in the queue.
- Search in Studio says why a model can't run here, instead of always saying that it isn't installed.
- **Models shows which speech, transcription, image and video models are loaded.** They said "Ready" while Running listed them.
- **Decisions shows why a decision failed** and offers "Try again" when trying again can help. Before, the page went on saying "Deciding…".
- **Memory is shown in GiB, and downloads, files and disk space in GB.** Pages and commands mixed the two, so the same model had two sizes.
- **The Backends page starts with what this computer can use.** Backends for other computers are in a list of their own.
- **Pages work again right after an update** behind a proxy that caches scripts, such as Cloudflare. The browser could mix scripts of two versions, and buttons, such as the chat model menu, then did nothing.
- **An answer that runs out of room says so,** also after a reload, and "Continue" goes on where it stopped, inside a table or code too. When the model spent all its room on thinking, Chat says that and offers "Answer now". When the answer fills all the model can hold, Chat says that it can't go on.
- **Long answers in Chat no longer stop at 4,096 tokens.** They can use what is left of the model's context, up to 32,768 tokens, and thinking gets at most half of that. API requests without a limit still stop at 4,096.
- **Chat says why a reply was refused.** When a model has no room to load or fails to start, the message now gives the reason and the figures, not only "The reply stopped before it finished."
- **No gap under the message box on iPhone** after the keyboard closes, and the latest message and the fields of Chat's sheets stay in view while it is open.
- **A transcript that failed can be tried again** while its recording is still kept, without choosing or recording it again.
- **Long names and chat templates in a model file are read quickly.**
- **"Translate to English" is offered only with models that can translate.** Whisper Turbo can't, and gave the words back in their own language.
- **"Use in Speech" on My voices** opens Speech with that voice chosen.
- **"Make again" makes another video.** It sent the same seed each time, so the clip came out the same. A seed can be fixed under "More", and each video shows the one it used.
- **"Avoid" is shown only for picture and video models it has an effect on.** The others ignore it.
- **"Vary" on a picture is now "Another",** which is what it does: the same words with a new seed.
- **Recent on Studio starts with what was made or is being made,** ahead of runs that failed or were stopped.
- **One person's recordings and pictures no longer push out someone else's** in Studio. The 48 results kept are now counted for each person. When memory for all of them is full, whoever holds the most loses their oldest.
- **The commands that put back a secret work as printed.** After a restore, and in `local-base secrets status`, they left out the data directory, so one for another directory changed the default one. Those for a sign-in provider and for email left out options they need.
- **One reply can no longer keep a chat from opening.** A reply with thousands of nested quotes left the chat and the list of chats empty, also after a reload. Such chats open again, and what is nested too deep to show is plain text. A long paragraph with many bold words no longer freezes the page either.

## [0.0.1] - Unreleased

The first release: a self-hosted, OpenAI-compatible gateway for local AI models, with a command line and a web interface. It runs chat, embeddings, speech, transcription, images and video, and checks that each model fits in memory before loading it.

### Added

- **Windows x64 preview:** an unsigned ZIP with CPU inference, a background task that starts at sign-in, and experimental, unverified NVIDIA support. See [installation](docs/install.md#windows-x64-preview).
- **A web interface:** Chat, Models, Running now, voices, Settings and Admin, and Studio pages for Image, Speech, Transcribe, Video, Decisions and Search.
- **Runs that survive leaving the page:** generation started in the web interface carries on, and the page picks it up when you return. Their output is kept in `<root>/runs/` in plain text for up to 30 minutes after they end.
- **First-run sign-in link:** `local-base access login-link`, for a browser on the same computer. See [first-run sign-in](docs/first-run-sign-in.md).
- **Stateless Responses API:** `POST /v1/responses` for text, JSON Schema output and function calls, with streaming.
- **`POST /v1/decisions`,** beside `POST /v1/systemone`, for decision models.
- **`local-base connect`** prints settings for other apps, including the [Vercel AI SDK](docs/ai-sdk.md), opencode and Codex CLI. See [connect an app](docs/connect.md).
- **Model imports** from Hugging Face, direct links and local files, with private download headers, automatic backend detection and a choice of backend on each computer.
- **Every model type llama.cpp can run** for chat, embeddings or decisions starts automatically. Ones not tried here are marked likely to work.
- **Models by task:** `models recommend --task` and `models provision`. It offers a quick start and the best model for this computer, as the first-run page does. Previews with `models search --preview` and `models add --dry-run` say before a download when LocalBase wouldn't choose a backend for the model by itself. See [find and install models](docs/user-catalog.md).
- **A catalog feed, off by default.** `local-base models feed use on` lets a running gateway fetch new models between releases. See [the catalog feed](docs/user-catalog.md#the-catalog-feed).
- **Placement:** run each model automatically, on the GPU only, on the CPU only or split between them.
- **A choice of NVIDIA GPU:** on a computer with several, every model runs on the one its memory was planned for. Choose it with `CUDA_VISIBLE_DEVICES`. Not tried on real hardware. See [several NVIDIA GPUs](docs/platforms.md#several-nvidia-gpus).
- **An ordered list of default chat models,** from which LocalBase picks the first that fits.
- **Unload a model** from the web interface or with `POST /_localbase/models/{id}/unload`.
- **Usage totals:** hourly counts by key, model and route, kept on this computer. See [usage](docs/usage.md).
- **Backup and restore** of settings, keys and voices. See [backup](docs/backup.md).
- **Signed upgrades:** `local-base upgrade` verifies a signed release and keeps the previous executable for `upgrade rollback`. See [upgrades](docs/upgrade.md).
- **OpenTelemetry metrics** beside traces and logs, and Prometheus metrics at `GET /metrics`.
- **One readable trace for each request,** from the queue and model load to the tokens, with no file names, paths or addresses in it. See [telemetry](docs/operations.md#telemetry).
- **Host and admission API:** `GET /_localbase/host` and `GET /_localbase/models/{id}/admission`. See [host and admission API](docs/host-api.md).
- **A backend with nothing to run is not offered:** where LocalBase has no package for a built-in backend and you have no program for it, its rating says so.
- **CrispASR speech** on macOS and Windows, with `local-base speech marking on|off`. See [speech marking](docs/speech-marking.md).
- **Failed installs say why.** See [install failures](docs/install-failures.md).
- **Linux says what it needs:** a missing library or a system too old for a runtime is named with what to install, `doctor` checks for it, and `start` says when the service would stop at sign-out. See [what Linux needs](docs/install.md#what-linux-needs).
- **`--dry-run`** for `reset` and `uninstall`, and `models remove-weights` to free disk space.
- **Protection from locking yourself out:** an access change that would leave no administrator answers `409 would_lock_out_admins`.
- **Each image's seed** in `data[i].seed`, and `X-Localbase-Audio-Truncated` on speech that was cut.

### Known limits

- **Linux isn't qualified for everyday use.** Its image and Qwen3 speech runtimes need a Vulkan driver, because they have no CPU version. See [what Linux needs](docs/install.md#what-linux-needs).
- **Windows hasn't been tried on a real computer,** only started on GitHub's machines, without a model. The executable has no publisher signature, so Windows may warn or block it.
- Intel Macs have no model runtimes, and Linux on ARM64 has one only for transcription.
- **NVIDIA GPUs are barely tested.** A few requests of each kind ran on [one computer with one NVIDIA GPU](docs/platforms.md#linux-with-an-nvidia-gpu). Long use, other cards and several GPUs are untested.
- Memory defaults have been tried on a virtual Mac with 8 and 16 GB, not on a real one, and not with pictures. The smallest chat model was always refused on 8 GB. It loaded on 16 GB, but may be refused with many apps open. See [small Macs](docs/platforms.md#macs-with-8-16-or-24-gb).
- Real phones and microphones are untested, and video hasn't had a real run through the web page.
- Upgrades have been rehearsed only with test keys, and not with a real Linux or Windows service. An upgrade between two signed public releases needs a second release.
