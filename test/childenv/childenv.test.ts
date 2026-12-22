// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a backend gets of the gateway's environment: everything but credentials. */
import { expect, test } from "bun:test"
import { clean, cleanRecord } from "../../src/childenv/childenv.ts"

const CREDENTIALS = [
  ...["LOCALBASE_API_KEY", "LOCALBASE_SERVICE_TOKEN", "LOCALBASE_SERVICE_ID", "localbase_api_key", "LOCALBASE_ROOT"],
  ...["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "AWS_SESSION_TOKEN"],
  ...["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS"],
  ...["AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "OPENAI_API_KEY", "ANTHROPIC_APIKEY", "TLS_PRIVATE_KEY"],
  ...["CLIENT_SECRET", "APP_SECRETS", "DB_PASSWORD", "SMB_PASSWD", "MYSQL_PWD", "SSH_AUTH_SOCK"],
  ...["AZURE_CREDENTIAL", "GOOGLE_APPLICATION_CREDENTIALS"]
]
const NEEDED = [
  ...["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TZ", "SHELL", "PWD", "OLDPWD", "EMPTY"],
  ...[
    "LD_LIBRARY_PATH",
    "DYLD_LIBRARY_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "CUDA_VISIBLE_DEVICES",
    "CUDA_DEVICE_ORDER"
  ],
  ...["HF_HOME", "HF_TOKENIZERS_CACHE", "TOKENIZERS_PARALLELISM", "LLAMA_MAX_TOKENS", "OMP_NUM_THREADS"],
  ...["OTEL_SERVICE_NAME", "CRISPASR_MISAKI_DICT_PATH", "FAKE_CANCEL_LOG", "SECRETARY"]
]

test("only credentials stay behind, and the rest keeps its order", () => {
  const entries = (names: Array<string>) => names.map((name) => (name === "EMPTY" ? "EMPTY=" : `${name}=x`))
  expect(CREDENTIALS.filter((name) => clean([`${name}=x`]).length > 0)).toEqual([])
  const needed = [...entries(NEEDED), "NOEQUALS", "PATH=second"]
  expect(clean([...entries(CREDENTIALS), ...needed])).toEqual(needed)
})

test("an environment given as a record is cleaned the same way", () => {
  expect(cleanRecord({ PATH: "/usr/bin", HF_TOKEN: "x", TOKENIZERS_PARALLELISM: "false", GONE: undefined })).toEqual({
    PATH: "/usr/bin",
    TOKENIZERS_PARALLELISM: "false"
  })
})
