# FAQ

**Does anything leave my machine?**
No prompts or outputs. LocalBase uses the network to download what you ask for, to search the web if you [set that up](web-search.md), and to use the [tools you add](tools.md). Telemetry is off unless you set up a collector. See [privacy](privacy.md).

**Why does a request need a `model`?**
LocalBase runs the model you name and doesn't substitute another. `GET /v1/models` lists the choices.

**Can I run several models at once?**
One of each type: one chat model, one speech model and so on, if memory allows.

**Why was my model refused when I have free memory?**
LocalBase plans for what the model needs while running, plus a reserve for the system, not only the file size. `local-base models show <id>` shows the figures. See [why a model was refused](model-refusals.md).

**Can I use a model that isn't in the catalog?**
Yes: [import it](user-catalog.md) from Hugging Face, a link or a local file. The project hasn't tested imported models, and their memory figures are estimates.

**Does it work on Windows?**
There is an unsigned [Windows x64 preview](install.md#windows-x64-preview).

**Does it work with NVIDIA GPUs?**
Chat, images and transcription ran on one Linux computer with one. Speech crashed there. See [what was tried](platforms.md#linux-with-an-nvidia-gpu).

**Is it safe to expose to the internet?**
Only through an authenticated HTTPS proxy or tunnel, with a sign-in provider set up. See [authentication](authentication.md).

**Where are my chats?**
In your browser, not on the server, and only if you turn on saving. The output of a reply in progress is also kept on the server for a short time. See [what is stored](privacy.md#what-is-stored-and-where).

**What's the license?**
AGPL-3.0-or-later. Models have their own licenses, shown in the catalog.
