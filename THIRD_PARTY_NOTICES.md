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

The `whisper-server`, `sd-server` and `tts-server` packages are built by this project from pinned sources and published on [its releases](https://github.com/timsexperiments/LocalBase/releases), each with its own license notices. The notices that the `whisper-server` and `sd-server` packages leave out are [below](#more-code-in-whisper-server-and-sd-server).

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

## More code in whisper-server and sd-server

| Component | In | License | Copyright |
| --- | --- | --- | --- |
| [cpp-httplib](https://github.com/yhirose/cpp-httplib) | Both | MIT | Copyright (c) 2025 Yuji Hirose. All rights reserved. |
| [JSON for Modern C++](https://github.com/nlohmann/json) | whisper-server | MIT | Copyright (c) 2013-2022 Niels Lohmann |
| Flexible and Economical UTF-8 Decoder, in JSON for Modern C++ | Both | MIT | Copyright (c) 2008-2009 Bjoern Hoehrmann <bjoern@hoehrmann.de> |
| Grisu2, in JSON for Modern C++ | Both | MIT | Copyright (c) 2009 Florian Loitsch |
| [YaRN](https://github.com/jquesnelle/yarn) | Both | MIT | Copyright (c) 2023 Jeffrey Quesnelle and Bowen Peng |
| [Arm Optimized Routines](https://github.com/ARM-software/optimized-routines) | Both | MIT | Copyright (c) 1999-2022, Arm Limited. |
| [FP16](https://github.com/Maratyszcza/FP16) | Both | MIT | Copyright (c) 2017 Facebook Inc., Copyright (c) 2017 Georgia Institute of Technology, Copyright 2019 Google LLC |
| [Vulkan-Headers](https://github.com/KhronosGroup/Vulkan-Headers) and Vulkan-Hpp | Both, on Linux | MIT | Copyright 2015-2024 The Khronos Group Inc. |
| [SPIRV-Headers](https://github.com/KhronosGroup/SPIRV-Headers) | Both, on Linux | [Khronos's](#spirv-headers-license) | Copyright (c) 2014-2024 The Khronos Group Inc. |
| [miniz](https://github.com/richgel999/miniz) | sd-server | MIT | Copyright 2013-2014 RAD Game Tools and Valve Software, Copyright 2010-2014 Rich Geldreich and Tenacious Software LLC, Copyright 2016 Martin Raiber. All Rights Reserved. |
| [zip](https://github.com/kuba--/zip) | sd-server | MIT | All Rights Reserved. |
| [NumCpp](https://github.com/dpilger26/NumCpp) | sd-server | MIT | Copyright (C) 2018-2023 David Pilger |
| [k-diffusion](https://github.com/crowsonkb/k-diffusion) | sd-server | MIT | Copyright (c) 2022 Katherine Crowson |
| [Gradient estimation sampler](https://github.com/ToyotaResearchInstitute/gradient-estimation-sampler) | sd-server | MIT | Copyright (c) 2023 Toyota Research Institute. |
| [Stable Diffusion 3.5](https://github.com/Stability-AI/sd3.5) | sd-server | MIT | Copyright © 2024 Stability AI |
| [PyTorch](https://github.com/pytorch/pytorch) | sd-server | [BSD-3-Clause](#pytorch-license) | With its license text |
| [SentencePiece](https://github.com/google/sentencepiece) | sd-server | Apache-2.0 | Google Inc. |
| [Ideogram 4](https://github.com/ideogram-oss/ideogram4), [diff-sampler](https://github.com/zju-pi/diff-sampler), [FLUX](https://github.com/black-forest-labs/flux) and [FLUX.2](https://github.com/black-forest-labs/flux2) schedulers | sd-server | Apache-2.0 | Their authors |
| [Stable Diffusion web UI](https://github.com/AUTOMATIC1111/stable-diffusion-webui) random numbers and prompt weights | sd-server | AGPL-3.0 | Copyright (c) 2023 AUTOMATIC1111 |
| Vocabulary of [CLIP](https://github.com/openai/CLIP) | sd-server | MIT | Copyright (c) 2021 OpenAI |
| Vocabularies of T5, umT5, Qwen and Mistral | sd-server | Apache-2.0 | Google, Alibaba Cloud and Mistral AI |
| Vocabulary of Gemma | sd-server | [Gemma Terms of Use](https://ai.google.dev/gemma/terms) | Google |

Release archives have the Apache-2.0 text further down, under pdf.js, and the AGPL-3.0 text in `LICENSE`. `SOURCE.sd-server.json` in the `sd-server` package names the source it was built from. Gemma is provided under and subject to the Gemma Terms of Use found at ai.google.dev/gemma/terms.

### MIT license

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

### SPIRV-Headers license

Copyright (c) 2014-2024 The Khronos Group Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and/or associated documentation files (the "Materials"),
to deal in the Materials without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Materials, and to permit persons to whom the
Materials are furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Materials.

MODIFICATIONS TO THIS FILE MAY MEAN IT NO LONGER ACCURATELY REFLECTS KHRONOS
STANDARDS. THE UNMODIFIED, NORMATIVE VERSIONS OF KHRONOS SPECIFICATIONS AND
HEADER INFORMATION ARE LOCATED AT https://www.khronos.org/registry/

THE MATERIALS ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM,OUT OF OR IN CONNECTION WITH THE MATERIALS OR THE USE OR OTHER DEALINGS
IN THE MATERIALS.

### PyTorch license

From PyTorch:

Copyright (c) 2016-     Facebook, Inc            (Adam Paszke)
Copyright (c) 2014-     Facebook, Inc            (Soumith Chintala)
Copyright (c) 2011-2014 Idiap Research Institute (Ronan Collobert)
Copyright (c) 2012-2014 Deepmind Technologies    (Koray Kavukcuoglu)
Copyright (c) 2011-2012 NEC Laboratories America (Koray Kavukcuoglu)
Copyright (c) 2011-2013 NYU                      (Clement Farabet)
Copyright (c) 2006-2010 NEC Laboratories America (Ronan Collobert, Leon Bottou, Iain Melvin, Jason Weston)
Copyright (c) 2006      Idiap Research Institute (Samy Bengio)
Copyright (c) 2001-2004 Idiap Research Institute (Ronan Collobert, Samy Bengio, Johnny Mariethoz)

From Caffe2:

Copyright (c) 2016-present, Facebook Inc. All rights reserved.

All contributions by Facebook:
Copyright (c) 2016 Facebook Inc.

All contributions by Google:
Copyright (c) 2015 Google Inc.
All rights reserved.

All contributions by Yangqing Jia:
Copyright (c) 2015 Yangqing Jia
All rights reserved.

All contributions by Kakao Brain:
Copyright 2019-2020 Kakao Brain

All contributions by Cruise LLC:
Copyright (c) 2022 Cruise LLC.
All rights reserved.

All contributions by Tri Dao:
Copyright (c) 2024 Tri Dao.
All rights reserved.

All contributions by Arm:
Copyright (c) 2021, 2023-2025 Arm Limited and/or its affiliates

All contributions from Caffe:
Copyright(c) 2013, 2014, 2015, the respective contributors
All rights reserved.

All other contributions:
Copyright(c) 2015, 2016 the respective contributors
All rights reserved.

Caffe2 uses a copyright model similar to Caffe: each contributor holds
copyright over their contributions to Caffe2. The project versioning records
all such contribution and copyright details. If a contributor wants to further
mark their specific copyright on a particular contribution, they should
indicate their copyright solely in the commit message of the change when it is
committed.

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

3. Neither the names of Facebook, Deepmind Technologies, NYU, NEC Laboratories America
   and IDIAP Research Institute nor the names of its contributors may be
   used to endorse or promote products derived from this software without
   specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
