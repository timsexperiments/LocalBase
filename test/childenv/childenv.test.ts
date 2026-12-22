// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a backend gets of the gateway's environment: what it needs, and nothing it isn't known to. */
import { expect, test } from "bun:test"
import { inherited } from "../../src/childenv/childenv.ts"

test.each([
  ["the basics", true, ["PATH", "HOME", "TMPDIR", "TZ", "LANG", "LC_ALL"]],
  ["library paths", true, ["LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH"]],
  ["GPU settings", true, ["CUDA_VISIBLE_DEVICES", "NVIDIA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "VK_ICD_FILENAMES"]],
  ["GGML settings", true, ["GGML_METAL_PRECOMPILED_DISABLE", "OMP_NUM_THREADS"]],
  ["Windows's own, in its case", true, ["Path", "SystemRoot", "LocalAppData"]],
  ["the gateway's settings", false, ["LOCALBASE_API_KEY", "LOCALBASE_SERVICE_TOKEN", "LOCALBASE_ROOT"]],
  ["named credentials", false, ["HF_TOKEN", "AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK", "OTEL_EXPORTER_OTLP_HEADERS"]],
  [
    "credentials whose name doesn't say so",
    false,
    ["DATABASE_URL", "GITHUB_PAT", "SENTRY_DSN", "HTTPS_PROXY", "PGPASS"]
  ],
  ["a credential among GPU settings", false, ["NVIDIA_API_KEY"]],
  ["code to load into every program", false, ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS"]],
  ["a backend's own settings", false, ["LLAMA_API_KEY", "LLAMA_ARG_HOST"]]
])("%s: passed on is %p", (_, passed, names) => {
  const env = Object.fromEntries(names.map((name) => [name, "x"]))
  expect(inherited({ ...env, GGML_UNSET: undefined })).toEqual(passed ? env : {})
})
