// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// internal/childenv/childenv_test.go
import { describe, expect, test } from "bun:test"
import { clean, cleanRecord } from "../../src/childenv/childenv.ts"

describe("childenv", () => {
  test.each([
    "LOCALBASE_API_KEY=x",
    "LOCALBASE_SERVICE_TOKEN=x",
    "LOCALBASE_SERVICE_ID=x",
    "localbase_api_key=x",
    "HF_TOKEN=x",
    "HUGGING_FACE_HUB_TOKEN=x",
    "OTEL_EXPORTER_OTLP_HEADERS=x",
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS=x",
    "GITHUB_TOKEN=x",
    "AWS_SECRET_ACCESS_KEY=x",
    "AWS_ACCESS_KEY_ID=x",
    "OPENAI_API_KEY=x",
    "ANTHROPIC_APIKEY=x",
    "CLIENT_SECRET=x",
    "APP_SECRETS=x",
    "DB_PASSWORD=x",
    "SMB_PASSWD=x",
    "MYSQL_PWD=x",
    "AWS_SESSION_TOKEN=x",
    "GH_TOKEN=x",
    "AZURE_CREDENTIAL=x",
    "GOOGLE_APPLICATION_CREDENTIALS=x",
    "TLS_PRIVATE_KEY=x",
    "SSH_AUTH_SOCK=x"
  ])("credentials stay behind: %s", (entry) => {
    expect(clean([entry])).toEqual([])
  })

  test("what a backend needs stays", () => {
    const keep = [
      "PATH=/usr/bin",
      "HOME=/home/a",
      "USER=a",
      "LANG=C",
      "LC_ALL=C",
      "TMPDIR=/tmp",
      "TZ=UTC",
      "SHELL=/bin/sh",
      "LD_LIBRARY_PATH=/x",
      "DYLD_LIBRARY_PATH=/x",
      "DYLD_FALLBACK_LIBRARY_PATH=/x",
      "CUDA_VISIBLE_DEVICES=0",
      "CUDA_DEVICE_ORDER=PCI_BUS_ID",
      "HF_HOME=/x",
      "TOKENIZERS_PARALLELISM=false",
      "HF_TOKENIZERS_CACHE=/x",
      "LLAMA_MAX_TOKENS=8",
      "SECRETARY=x",
      "PWD=/x",
      "OLDPWD=/x",
      "OMP_NUM_THREADS=4",
      "OTEL_SERVICE_NAME=x",
      "CRISPASR_MISAKI_DICT_PATH=/x",
      "FAKE_CANCEL_LOG=/x",
      "EMPTY=",
      "NOEQUALS"
    ]
    expect(clean(keep)).toEqual(keep)
  })

  test("order is kept, and the input is not changed", () => {
    const input = ["A=1", "HF_TOKEN=x", "A=2", "B=3"]
    expect(clean(input)).toEqual(["A=1", "A=2", "B=3"])
    expect(input).toHaveLength(4)
  })

  test("a record environment is cleaned the same way", () => {
    expect(
      cleanRecord({
        PATH: "/usr/bin",
        HF_TOKEN: "x",
        TOKENIZERS_PARALLELISM: "false",
        LOCALBASE_ROOT: "/r",
        GONE: undefined
      })
    ).toEqual({ PATH: "/usr/bin", TOKENIZERS_PARALLELISM: "false" })
  })
})
