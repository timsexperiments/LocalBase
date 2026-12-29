# Third-party notices

LocalBase is licensed under AGPL-3.0-or-later. Release archives carry this file as `THIRD_PARTY_NOTICES.txt`, followed by the license texts of htmx, pdf.js, the fonts, the Bun runtime and the JavaScript packages in the binary, which `scripts/package.ts` adds.

## Inside the LocalBase binary

| Component | Version | License | Source |
| --- | --- | --- | --- |
| htmx | 2.0.10 | 0BSD | <https://github.com/bigskysoftware/htmx> |
| pdf.js, its parser changed by `scripts/vendor-pdfjs.ts` | 6.5.438 | Apache-2.0 | <https://github.com/mozilla/pdf.js> |
| core-js, inside pdf.js | 3.51.0 | MIT | <https://github.com/zloirock/core-js> |
| PDFium's JBIG2 and fax decoder, from pdf.js | 6.5.438 | BSD-3-Clause and Apache-2.0 | <https://pdfium.googlesource.com/pdfium/> |
| OpenJPEG, from pdf.js | 6.5.438 | BSD-2-Clause | <https://github.com/uclouvain/openjpeg> |
| Adobe character maps, from pdf.js | 6.5.438 | BSD-3-Clause | <https://github.com/adobe-type-tools/cmap-resources> |
| Tailwind CSS (compiled output) | 4.3.3 | MIT | <https://github.com/tailwindlabs/tailwindcss> |
| Figtree font | Variable, Latin subset | OFL-1.1 | <https://github.com/erikdkennedy/figtree> and `assets/web/static/fonts/` |
| Newsreader font | Variable, Latin subset | OFL-1.1 | <https://github.com/productiontype/Newsreader> and `assets/web/static/fonts/` |
| Silero VAD | 5.1.2, converted for whisper.cpp | MIT | <https://github.com/snakers4/silero-vad> and <https://huggingface.co/ggml-org/whisper-vad> |
| Bun runtime | With its license text | MIT, with components under other licenses | <https://github.com/oven-sh/bun> |
| Effect and its Bun and SQLite packages | With its license text | MIT | <https://github.com/Effect-TS/effect> |
| ws | With its license text | MIT | <https://github.com/websockets/ws> |

## Downloaded when you ask for them

These aren't in the LocalBase binary or archives. LocalBase downloads pinned, checksum-verified builds into your data directory and runs them as separate processes. Their own licenses apply.

| Component | Used for | License | Source |
| --- | --- | --- | --- |
| llama.cpp | Chat, embeddings, decisions | MIT | <https://github.com/ggml-org/llama.cpp> |
| whisper.cpp | Speech to text | MIT | <https://github.com/ggml-org/whisper.cpp> |
| stable-diffusion.cpp | Image and video | MIT | <https://github.com/leejet/stable-diffusion.cpp> |
| CrispASR | Text to speech (macOS ARM64) | MIT | <https://github.com/CrispStrobe/CrispASR> |
| misaki dictionary data | Pronunciation for CrispASR | Apache-2.0 | <https://github.com/hexgrad/misaki> |
| FFmpeg, macOS builds by Martin Riedl | Video conversion | GPL-3.0-or-later, as the pinned macOS ARM64 build reports | <https://ffmpeg.martin-riedl.de> and <https://ffmpeg.org> |
| FFmpeg, Linux and other builds through ffmpeg-static | Video conversion | GPL-3.0 | <https://github.com/eugeneware/ffmpeg-static> and <https://ffmpeg.org> |

The `whisper-server`, `sd-server` and `tts-server` packages are built by this project from pinned sources and published on [its releases](https://github.com/timsexperiments/LocalBase/releases), each with its own license notices.

## Models

LocalBase doesn't redistribute model weights. See [model licenses](docs/model-licenses.md).

## Tailwind CSS and core-js license

MIT License

Tailwind CSS: Copyright (c) Tailwind Labs, Inc.

core-js: Copyright (c) 2013–2025 Denis Pushkarev (zloirock.ru), Copyright (c) 2025–2026 CoreJS Company (core-js.io)

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN
AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Silero VAD license

MIT License

Copyright (c) 2020-present Silero Team

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN
AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
