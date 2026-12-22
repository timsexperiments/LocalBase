# Video support and limits

**Video is experimental.** It runs on Macs with Apple Silicon, and in the [Windows preview](install.md#windows-x64-preview) with an NVIDIA GPU, which nobody has checked on real hardware. It isn't supported on Linux.

Experimental models are hidden until you allow them. Set `allowExperimental = true` under `[models]` in a [configuration file](declarative-config.md), then apply it.

| Model | Takes | Status |
| --- | --- | --- |
| `fastwan2.2-ti2v-5b-q6_k` | Text, and an optional first frame as a PNG | Text to video has been run on Apple Silicon. A first frame hasn't been measured |
| `wan2.2-s2v-14b-fp8` | A portrait and speech | Can't run on any computer LocalBase supports today |

- Clips are silent, except that the speech model's clip carries the audio you gave it. Adding a separate voiceover doesn't match lips to it.
- Memory figures are what LocalBase reserves, not limits or promises. FastWan's was measured on Apple Silicon. See [memory calibration](memory-calibration.md).
- Quality, motion, longer clips and running two jobs at once haven't been assessed.
