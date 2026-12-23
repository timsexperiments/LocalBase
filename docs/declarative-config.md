# Configuration file

`local-base config` manages the gateway's address, runtimes, model choices and memory settings as one TOML file, without prompts. Use it to keep settings in version control or to set up several computers the same way.

```sh
local-base config show > local-base.toml
local-base config validate --file local-base.toml
local-base config plan --file local-base.toml
local-base config apply --file local-base.toml
```

On a new computer, `local-base config show --defaults` prints a starting file for that hardware, without creating anything. `--file -` reads from stdin.

## The file

Every field is required, unknown fields are refused, and values aren't converted. Model ids must exist in the catalog, and an active model must also be selected. Leave a list empty to turn that type off, except chat.

```toml
version = 1

[gateway]
host = "127.0.0.1"
port = 2273

[runtime]
llmHost = "127.0.0.1"
llmPort = 18000
ctxSize = 131072
ctxMode = "auto"
parallel = "auto"
sttHost = "127.0.0.1"
sttPort = 18080

[models]
allowExperimental = false
selectedLlmModels = ["qwen3.5-4b-q4_k_m"]
selectedSttModels = ["whisper-base-q8_0"]
selectedTtsModels = []
selectedImageModels = []
selectedVideoModels = []
activeLlmModel = "qwen3.5-4b-q4_k_m"
activeSttModel = "whisper-base-q8_0"
activeTtsModel = ""
activeImageModel = ""
activeVideoModel = ""

[memory.systemReserve]
percent = 15
minimumGb = 8

[memory.acceleratorReserve]
percent = 10
minimumGb = 2
```

| Setting | Meaning |
| --- | --- |
| `gateway.host`, `gateway.port` | Where the gateway listens |
| `runtime.llmHost`, `runtime.llmPort` | Where the chat runtime listens. `sttHost` and `sttPort` do the same for transcription. Runtimes listen only on this computer, so `0.0.0.0` is treated as `127.0.0.1` |
| `runtime.ctxSize` | The most context a chat model may use, 2048 or more |
| `runtime.ctxMode` | `auto` lowers `ctxSize` to what memory allows. `explicit` uses it as it is, even if memory is tight |
| `runtime.parallel` | How many chat requests run at once: `"auto"`, or 1 to 4 |
| `models.allowExperimental` | Allow models marked experimental |
| `memory.systemReserve` | Memory to keep free for the system: a percentage, and at least this many GiB. See [the memory reserve](memory-reserve-guide.md) |
| `memory.acceleratorReserve` | The same for the memory of a separate GPU |

**The file never holds secrets.** `show` leaves out tokens, keys and telemetry settings, and `apply` keeps the ones already saved. It doesn't install models either. Run `local-base models install --all` for that.

## Applying it

`plan` lists each change with its value before and after. With `--detailed-exit-code` it exits 0 for no changes and 2 for some.

`apply` saves everything at once, or nothing. Changes to runtimes and models take effect straight away. Changes to the gateway's address and to memory need a restart, which `--restart` controls:

| `--restart` | What happens |
| --- | --- |
| `auto` (default) | Restarts the service if a change needs it and it is installed. Never installs one. Refuses if the gateway was started with `serve`, because it can't restart that |
| `always` | Restarts the service even with no changes, and installs it if there is none |
| `never` | Saves only, and says when a restart is needed |

`--wait` waits up to 30 seconds for the gateway to accept requests. That doesn't mean a model is loaded. Where no gateway runs yet, use it with `--restart always`.

If a restart fails, the settings stay saved, `apply` exits 1, and running it again tries once more. `show` and `plan` say when saved settings are still waiting for a restart. A flag given to `serve` wins over the file for as long as that gateway runs.
