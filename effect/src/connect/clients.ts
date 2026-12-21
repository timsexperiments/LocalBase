// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The client templates (internal/connect/clients.go).
 *
 * Each client's fields come from its own current documentation, not from memory, and
 * were last checked on CHECKED. `run` marks the ones whose snippets have been run for real
 * against a gateway (DESIGN §30.7). Setting it for another client means having run that
 * client, and every other one says it was not (docs/connect.md asks for help with them).
 *
 * Marks: @BASE@ the /v1 URL, @ROOT@ the same without /v1, @MODEL@, @KEY@, @ENV@ the key's
 * variable, @CONTEXT@ and @OUTPUT@ token budgets. A value goes inside quotes in every
 * template, so escape can keep it a value.
 */

/** When these were last compared with each client's documentation. */
export const CHECKED = "2026-11-02"

export const GROUP_CODE = "Code"
export const GROUP_AGENTS = "Editors and agents"
export const GROUP_APPS = "Apps"

/** The groups, in the order they are shown. */
export const GROUPS: ReadonlyArray<string> = [GROUP_CODE, GROUP_AGENTS, GROUP_APPS]

export interface FieldTemplate {
  readonly label: string
  readonly value: string
}

export interface SnippetTemplate {
  readonly label: string
  readonly path?: string
  readonly language: string
  readonly text?: string
  readonly main?: boolean
  readonly fields?: ReadonlyArray<FieldTemplate>
}

/**
 * How the snippets ask for generation. "default" is what every client gets unless a person asks
 * for another. "low-latency" asks the chat template not to think first, where a client's own
 * configuration can say so.
 */
export type Preset = "default" | "low-latency"

/** The presets, default first. */
export const PRESETS: ReadonlyArray<Preset> = ["default", "low-latency"]

/** A client's low-latency variant: other snippets, or none when its default already asks for it. */
export interface LowLatencyTemplate {
  /** In place of the default snippets; absent when they already are low-latency. */
  readonly snippets?: ReadonlyArray<SnippetTemplate>
  /** What changes, and what it depends on. Printed beside the snippets. */
  readonly why: string
}

export interface ClientTemplate {
  readonly id: string
  readonly name: string
  readonly group: string
  readonly docs: string
  readonly note?: string
  readonly run?: boolean
  readonly snippets: ReadonlyArray<SnippetTemplate>
  /** Only clients whose configuration can carry the request have one. */
  readonly lowLatency?: LowLatencyTemplate
}

/** A client that cannot work. */
export interface Limit {
  readonly name: string
  readonly why: string
  readonly docs: string
}

const exportKey = `export @ENV@='@KEY@'`

const setKey = (): SnippetTemplate => ({ label: "Set your key", language: "sh", text: exportKey })

/**
 * opencode's provider. Low latency adds chat_template_kwargs to the model's options, which the
 * openai-compatible adapter sends in every request body and the gateway passes to the template.
 */
const opencodeProvider = (lowLatency: boolean): SnippetTemplate => ({
  label: "Add this provider",
  path: "~/.config/opencode/opencode.json",
  language: "json",
  main: true,
  text: `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "localbase": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "LocalBase",
      "options": {
        "baseURL": "@BASE@",
        "apiKey": "{env:@ENV@}"
      },
      "models": {
        "@MODEL@": {
          "name": "@MODEL@",
${
  lowLatency
    ? `          "limit": { "context": @CONTEXT@, "output": @OUTPUT@ },
          "options": {
            "chat_template_kwargs": { "enable_thinking": false }
          }
`
    : `          "limit": { "context": @CONTEXT@, "output": @OUTPUT@ }
`
}        }
      }
    }
  }
}
`
})

export const clientTemplates: ReadonlyArray<ClientTemplate> = [
  {
    id: "curl",
    name: "curl",
    group: GROUP_CODE,
    docs: "/openapi.json",
    run: true,
    snippets: [
      setKey(),
      {
        label: "Send a message",
        language: "sh",
        main: true,
        text: `curl '@BASE@/chat/completions' \\
  -H "Authorization: Bearer $@ENV@" \\
  -H 'Content-Type: application/json' \\
  -d '{"model": "@MODEL@", "messages": [{"role": "user", "content": "Say hello."}]}'
`
      }
    ]
  },
  {
    id: "python",
    name: "Python (OpenAI SDK)",
    group: GROUP_CODE,
    docs: "https://github.com/openai/openai-python",
    run: true,
    snippets: [
      { label: "Install it, and set your key", language: "sh", text: "pip install openai\n" + exportKey },
      {
        label: "Send a message",
        language: "python",
        main: true,
        text: `import os

from openai import OpenAI

client = OpenAI(
    base_url="@BASE@",
    api_key=os.environ["@ENV@"],
)

reply = client.chat.completions.create(
    model="@MODEL@",
    messages=[{"role": "user", "content": "Say hello."}],
)
print(reply.choices[0].message.content)
`
      }
    ],
    note: "Use chat.completions. Responses support is limited to stateless text and function calls."
  },
  {
    id: "javascript",
    name: "JavaScript (OpenAI SDK)",
    group: GROUP_CODE,
    docs: "https://github.com/openai/openai-node",
    run: true,
    snippets: [
      { label: "Install it, and set your key", language: "sh", text: "npm install openai\n" + exportKey },
      {
        label: "Send a message",
        language: "javascript",
        main: true,
        text: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "@BASE@",
  apiKey: process.env.@ENV@,
});

const reply = await client.chat.completions.create({
  model: "@MODEL@",
  messages: [{ role: "user", content: "Say hello." }],
});
console.log(reply.choices[0].message.content);
`
      }
    ],
    note: "Run it on a server or in Node. A key is refused from a web page, by design. Use chat.completions: Responses support is limited to stateless text and function calls."
  },

  {
    id: "ai-sdk",
    name: "Vercel AI SDK",
    group: GROUP_CODE,
    docs: "https://ai-sdk.dev/providers/ai-sdk-providers/openai",
    run: true,
    snippets: [
      { label: "Install and set your key", language: "sh", text: "bun add ai@7 @ai-sdk/openai@4 zod@4\n" + exportKey },
      {
        label: "Generate text on the server",
        language: "javascript",
        main: true,
        text: `import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";

const local = createOpenAI({ baseURL: "@BASE@", apiKey: process.env.@ENV@ });
const { text } = await generateText({ model: local("@MODEL@"), prompt: "Say hello." });
console.log(text);
`
      }
    ],
    note: "Server-side only. Use local.chat for Chat Completions. The default uses stateless Responses."
  },
  {
    id: "codex",
    name: "Codex CLI",
    group: GROUP_AGENTS,
    docs: "https://developers.openai.com/codex/config-reference/",
    run: true,
    snippets: [
      setKey(),
      {
        label: "Merge these settings into a dedicated Codex configuration",
        path: "$CODEX_HOME/config.toml",
        language: "toml",
        main: true,
        text: `model_reasoning_effort = "none"
model_reasoning_summary = "none"
model_provider = "localbase"
model = "@MODEL@"
web_search = "disabled"
model_context_window = @CONTEXT@

[model_providers.localbase]
name = "LocalBase"
base_url = "@BASE@"
wire_api = "responses"
requires_openai_auth = false
env_key = "@ENV@"
`
      }
    ],
    note: "Preview for local text and function tools. Use a tool-capable model, a separate CODEX_HOME and codex exec --no-subagents. Hosted tools, images and stored conversations are unsupported.",
    lowLatency: {
      why: "Low latency changes nothing here: these settings already ask for no reasoning, which the gateway passes to the chat template as enable_thinking set to false. It only shortens replies on chat templates that read enable_thinking."
    }
  },
  {
    id: "opencode",
    name: "opencode",
    group: GROUP_AGENTS,
    docs: "https://opencode.ai/docs/providers/",
    snippets: [setKey(), opencodeProvider(false)],
    note: "Merge this into your file if you already have one. Keep @ai-sdk/openai-compatible: opencode's other OpenAI adapter uses the Responses API.",
    lowLatency: {
      snippets: [setKey(), opencodeProvider(true)],
      why: "Low latency adds chat_template_kwargs with enable_thinking set to false to this model's request options. It only shortens replies on chat templates that read enable_thinking, and it applies to every request opencode sends to this model, title generation included."
    }
  },
  {
    id: "continue",
    name: "Continue",
    group: GROUP_AGENTS,
    docs: "https://docs.continue.dev/customize/model-providers/top-level/openai",
    snippets: [
      {
        label: "Add this model",
        path: "~/.continue/config.yaml",
        language: "yaml",
        main: true,
        text: `name: LocalBase
version: 0.0.1
schema: v1
models:
  - name: "@MODEL@"
    provider: openai
    model: "@MODEL@"
    apiBase: "@BASE@"
    apiKey: "@KEY@"
    defaultCompletionOptions:
      contextLength: @CONTEXT@
    roles: [chat, edit, apply]
`
      }
    ],
    note: "This file holds your key, so keep it private. Merge the model into your file if you already have one."
  },
  {
    id: "cline",
    name: "Cline",
    group: GROUP_AGENTS,
    docs: "https://docs.cline.bot/provider-config/openai-compatible",
    snippets: [
      {
        label: "In Cline's settings",
        language: "text",
        main: true,
        fields: [
          { label: "API Provider", value: "OpenAI Compatible" },
          { label: "Base URL", value: "@BASE@" },
          { label: "API Key", value: "@KEY@" },
          { label: "Model ID", value: "@MODEL@" }
        ]
      }
    ]
  },
  {
    id: "aider",
    name: "Aider",
    group: GROUP_AGENTS,
    docs: "https://aider.chat/docs/llms/openai-compat.html",
    snippets: [
      setKey(),
      {
        label: "Start it",
        language: "sh",
        main: true,
        text: `export OPENAI_API_BASE='@BASE@'
export OPENAI_API_KEY="$@ENV@"
aider --model 'openai/@MODEL@'
`
      }
    ]
  },
  {
    id: "zed",
    name: "Zed",
    group: GROUP_AGENTS,
    docs: "https://zed.dev/docs/ai/use-api-access#openai-compatible",
    snippets: [
      { label: "Set your key, then start Zed from this shell", language: "sh", text: exportKey },
      {
        label: "Add this provider",
        path: "~/.config/zed/settings.json",
        language: "json",
        main: true,
        text: `{
  "language_models": {
    "openai_compatible": {
      "localbase": {
        "api_url": "@BASE@",
        "available_models": [
          { "name": "@MODEL@", "display_name": "@MODEL@", "max_tokens": @CONTEXT@ }
        ]
      }
    }
  }
}
`
      }
    ],
    note: "Zed reads the key from the variable named after this provider, or you can enter it in its provider settings. Do not put it in settings.json."
  },
  {
    id: "goose",
    name: "goose",
    group: GROUP_AGENTS,
    docs: "https://goose-docs.ai/docs/getting-started/providers",
    snippets: [
      setKey(),
      {
        label: "Add this provider",
        path: "~/.config/goose/custom_providers/localbase.json",
        language: "json",
        main: true,
        text: `{
  "name": "localbase",
  "engine": "openai",
  "display_name": "LocalBase",
  "api_key_env": "@ENV@",
  "base_url": "@BASE@/chat/completions",
  "models": [{ "name": "@MODEL@", "context_limit": @CONTEXT@ }],
  "supports_streaming": true,
  "requires_auth": true
}
`
      }
    ]
  },

  {
    id: "open-webui",
    name: "Open WebUI",
    group: GROUP_APPS,
    docs: "https://docs.openwebui.com/getting-started/quick-start/connect-a-provider/starting-with-openai-compatible",
    snippets: [
      {
        label: "In Admin Settings, under Connections, add an OpenAI connection",
        language: "text",
        main: true,
        fields: [
          { label: "URL", value: "@BASE@" },
          { label: "API Key", value: "@KEY@" }
        ]
      }
    ],
    note: "It lists your models itself, from /v1/models. If it runs in Docker, 127.0.0.1 is the container itself: use an address the container can reach. Its browser-side direct connections cannot use a key."
  }
]

/**
 * Which well-known clients cannot work, and why, so nobody spends an evening finding out.
 * Checked with the clients above.
 */
export const UNUSABLE: ReadonlyArray<Limit> = [
  {
    name: "Cursor",
    why: "It sends requests through its own servers, so they cannot reach an address on this computer. Its documentation forum also reports that Agent mode needs the Responses API.",
    docs: "https://forum.cursor.com/t/cursor-cannot-connect-to-a-custom-url-compatible-with-the-openai-protocol/153906"
  }
]
