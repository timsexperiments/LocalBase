// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What each page says, and to whom: one row a state of a page. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { LLMPlan } from "../../src/runtime/plan.ts"
import type { LLMView } from "../../src/web/core.ts"
import { join } from "node:path"
import { verifyWith } from "../../src/install/checksums.ts"
import { WEB_SEARCH_KEY } from "../../src/store/settings.ts"
import { applyPolicy } from "../../src/auth/policyStore.ts"
import { byEmail, policy, role } from "../auth/helpers.ts"
import { run } from "../library/helpers.ts"
import { type AppOptions, CHAT_MODEL, OTHER_CHAT_MODEL, computer, expectText, openApp } from "./harness.ts"

const GIB = 2 ** 30
const LISTING_VOICES = {
  data: [{ id: "voice-0123456789ab", name: "Narrator <i>", durationMs: 4000, createdAt: "2026-10-20T10:00:00.000Z" }],
  limits: { minSeconds: 3, maxSeconds: 30 },
  consentStatement: "I have the right."
}

const POLICY = policy([role("deputy", "access:read", "access:manage")], [byEmail("deputy", "owner@example.com")])
const ROLES = [
  { name: "admin", description: "Admins", permissions: ["access:read", "access:manage"] },
  { name: "chat", description: "", permissions: ["inference:chat"] }
]
const ACCESS = {
  config: {
    origin: "https://lb.example.com",
    permissions: ["inference:chat"],
    provider: {
      kind: "direct",
      registrations: [{ kind: "oidc", id: "google", name: "Google", issuer: "https://accounts.google.com" }]
    }
  },
  policy: { roles: ROLES, bindings: [], defaultRole: "chat" },
  policyRevision: "abc123",
  roles: ROLES,
  users: [
    { id: "u1", email: "someone@example.test", status: "active", roles: ["admin"] },
    { id: "u2", email: "friend@example.com", status: "disabled", roles: ["chat"] }
  ]
}
const KEYS = {
  keys: [
    { id: "key_1", name: "laptop", prefix: "AbCd1234", scopes: ["inference:chat"] },
    { id: "key_2", name: "old", prefix: "ZzZz9999", scopes: ["models:read"], revokedAt: "2026-02-01T00:00:00.000Z" }
  ]
}
const admin = (access: object = ACCESS) => ({ "/_localbase/access-management": access, "/_localbase/api-keys": KEYS })

const latency = (p50: number | null, p95: number | null) => ({ p50, p95, p99: null, approximate: true })
const USAGE = {
  recording: true,
  retentionDays: 30,
  totals: {
    requests: 1240,
    failed: 3,
    refused: 12,
    cancelled: 7,
    errorRate: 0.0121,
    inputTokens: 91234,
    outputTokens: 40112,
    requestsWithTokens: 1190,
    latencyMs: latency(420, 2800),
    queueWaitMsAvg: 12
  },
  groups: [
    { principal: { kind: "api-key", id: "key_a", name: "my editor" }, requests: 800, latencyMs: latency(400, 2500) },
    { principal: { kind: "browser", id: "browser:0123456789abcdef" }, requests: 10, latencyMs: latency(null, null) },
    { model: "", requests: 5, latencyMs: latency(1, 1) }
  ],
  series: []
}

const memory = (localBase: object, busy = false) => ({
  host: {
    name: "Attic Mac",
    memory: {
      total: { bytes: 64 * GIB, source: "system" },
      available: { bytes: 30 * GIB, source: "system" },
      other: { bytes: 20 * GIB, source: "derived" },
      pressure: "healthy",
      localBase
    },
    activity: { busy, image: { inFlight: busy ? 1 : 0, queued: 0 } }
  }
})
const LOADED = memory(
  {
    bytes: 3 * GIB,
    source: "mixed",
    runtimes: [
      { runtime: "image", modelId: "dreamshaper-8-lcm", bytes: 2 * GIB, source: "measured" },
      { runtime: "tts", modelId: "qwen3-tts-1.7b-base-q4_k_m", bytes: GIB, source: "planned" },
      { runtime: "stt", modelId: null, bytes: 0, source: "planned" }
    ]
  },
  true
)

const UPDATE = {
  enabled: true,
  current: "0.2.0",
  latest: "v0.3.0",
  url: "https://example.test/r",
  updateAvailable: true
}
const update = (state: object) => ({ "/_localbase/update": state })

const PLACEMENT = {
  model: CHAT_MODEL,
  requested: { mode: "custom", gpuLayers: 0, contextSize: 16384, contextMode: "explicit", contextScope: "all models" },
  loaded: true,
  pendingNextLoad: true,
  resolved: {
    mode: "auto",
    platform: "discrete-nvidia",
    gpuLayers: 25,
    totalLayers: 25,
    cpuMoeLayers: 4,
    hostTensors: 24,
    hostLayers: [0, 1, 2, 3],
    hostBytes: 1696481280,
    freeVramBytes: 12476481536,
    reserveBytes: 536870912,
    note: "Experts stay in system memory.",
    plannedAt: "2026-10-25T10:00:00Z"
  },
  next: { mode: "custom", platform: "discrete-nvidia", gpuLayers: 0, totalLayers: 25, note: "Runs on the CPU." }
}
const IMAGE_MODELS = ["flux2-klein-4b-q4_0", "z-image-turbo-q4_0"]
const pictures = await computer({
  installed: IMAGE_MODELS,
  selected: { image: IMAGE_MODELS },
  active: { image: "flux2-klein-4b-q4_0" }
})
const placement = { "/_localbase/models/": PLACEMENT }

const choice = (file: string, quant: string, verdict: string, existing: string | null = null, free = 11) => ({
  path: `m-${file}.gguf`,
  sizeBytes: 2e9,
  partCount: 1,
  quant,
  modelId: `good-${quant.toLowerCase()}`,
  existing,
  fit: { verdict, minVramGb: 3, freeMemoryNeededGb: free, message: "Leaves room" },
  start: { backendId: "llama.cpp-metal", tryBackendId: null, warn: false, message: "LocalBase would choose llama.cpp." }
})
const wontStart = {
  backendId: null,
  tryBackendId: "llama.cpp-metal",
  warn: true,
  message: "LocalBase won't start <this>."
}
const hit = (repo: string, rest: object = {}) => ({
  repo,
  url: `https://huggingface.co/${repo}`,
  downloads: 12345,
  likely: { kind: "llm", label: "llm" },
  catalog: [],
  ...rest
})
const GOOD = {
  kind: "llm",
  defaultPath: "m-Q4_K_M.gguf",
  choices: [
    choice("IQ2_XS", "IQ2_XS", "fits"),
    choice("Q4_K_M", "Q4_K_M", "fits"),
    { ...choice("Q8_0", "q8", "tight", "built-in"), start: wontStart }
  ]
}
const FOUND = {
  cached: true,
  hits: [
    hit("org/Good-Model-GGUF", { preview: GOOD }),
    hit("org/Locked", { gated: true, reason: "This needs a token.", reasonCode: "hub_auth_required" }),
    hit("bartowski/Qwen_Qwen3.5-4B-GGUF")
  ]
}
const discovery = (reply: object) => ({ "/_localbase/model-discovery": reply })

const EMBEDDER = "qwen3-embedding-0.6b-q8_0"
const installState = (state: string) => ({
  models: [
    {
      id: CHAT_MODEL,
      operation: { action: "install", state, downloadedBytes: 1_000_000_000, totalBytes: 4_000_000_000 }
    }
  ]
})
const INSTALLING = installState("running")
const NOTE = "m.gguf was damaged or an older version and had to be downloaded again."
const finished = (operation: object) => ({
  models: [{ id: CHAT_MODEL, operation: { action: "install", downloadedBytes: 0, totalBytes: 0, ...operation } }]
})
const UNCHECKED = {
  state: "failed",
  detail: "Could not check it. The file is kept.",
  error: { reason: "check_failed" }
}
const REPLACING = { models: INSTALLING.models.map((m) => ({ ...m, operation: { ...m.operation, note: NOTE } })) }
const CANCELLED = installState("cancelled")
const DECIDER = "clef-flash-q4_k_m"
const IMAGE = "dreamshaper-8-lcm"
const studio = await computer({
  installed: [CHAT_MODEL, EMBEDDER, DECIDER, IMAGE],
  selected: { llm: [CHAT_MODEL, EMBEDDER, DECIDER], image: [IMAGE] }
})
const bare = await computer()
const withChat = await computer({
  installed: [CHAT_MODEL],
  selected: { llm: [CHAT_MODEL] },
  active: { llm: CHAT_MODEL }
})
const checked = await computer({ installed: [CHAT_MODEL], selected: { llm: [CHAT_MODEL] } })
const [weights] = checked.catalog.byId(CHAT_MODEL)!.artifacts
const chatDir = join(checked.rootDir, "models", "llm")
await run(verifyWith(join(chatDir, weights!.filename), weights!, chatDir, () => Effect.succeed(weights!.sha256)))
const halfway = await computer({ partial: [CHAT_MODEL] })
const OTHER_IMAGE = "sdxl-turbo"
const twoPictures = await computer({
  installed: [IMAGE, OTHER_IMAGE],
  selected: { image: [OTHER_IMAGE, IMAGE] },
  active: { image: OTHER_IMAGE }
})
const Q4 = "flux2-klein-4b-q4_0"
const Q8 = "flux2-klein-4b-q8_0"
const twins = await computer({ installed: [Q4, Q8], selected: { image: [Q4, Q8] }, active: { image: Q4 } })
const bothChats = await computer({
  installed: [CHAT_MODEL, OTHER_CHAT_MODEL],
  selected: { llm: [OTHER_CHAT_MODEL, CHAT_MODEL] },
  active: { llm: OTHER_CHAT_MODEL }
})
const listed = { ...bothChats.llm.config(), defaultLlms: [CHAT_MODEL, OTHER_CHAT_MODEL] }
const ordered = { ...bothChats, llm: { ...bothChats.llm, config: () => listed } }
const notOnDisk = await computer({ selected: { image: [IMAGE] } })

type State = [name: string, app: AppOptions, path: string, says: Array<string>, never?: Array<string>]

const shows = (states: ReadonlyArray<State>) =>
  test.each(states.map((s) => [s[0], s] as const))("%s", async (_, [, app, path, says, never]) => {
    expectText((await openApp(app).get(path)).body, says, never)
  })

describe("the shell", () => {
  shows([
    [
      "marks where the page is",
      bare,
      "/app/models",
      [`aria-current="page" aria-label="Models"`, "tabbar", "sidebar"],
      [`aria-current="page" aria-label="Chat"`, "data-logout", "maximum-scale", "user-scalable"]
    ],
    ["hides Admin", { as: ["models:read"] }, "/app/models", ["data-logout"], [`href="/app/admin"`]],
    ["shows Admin to who may open it", { as: ["models:read", "keys:read"] }, "/app/models", [`href="/app/admin"`]],
    [
      "signs out where the provider does",
      { as: ["models:read"], logoutURL: "https://edge.example/logout" },
      "/app/models",
      [`data-logout-url="https://edge.example/logout"`]
    ],
    [
      "names a person with no permissions and lets them switch",
      { as: [] },
      "/app/chat",
      ["doesn’t have access yet", "someone@example.test", "data-logout", `href="/app/login?switch=1"`]
    ],
    ["says there is no such page", {}, "/app/nope", ["This page isn’t here", `href="/app"`]]
  ])
})

describe("chat", () => {
  test("says of a model's tools what the model's own page says, and not known isn't no", async () => {
    const unknown = "qwen3.5-0.8b-q4_k_m"
    const app = openApp(await computer({ installed: [CHAT_MODEL], selected: { llm: [CHAT_MODEL, unknown] } }))
    const data = /id="chat-models">(.*?)<\/script>/.exec((await app.get("/app/chat")).body)![1]!
    const listed = new Map((JSON.parse(data) as Array<{ id: string; tools?: boolean }>).map((m) => [m.id, m.tools]))
    expect([listed.get(CHAT_MODEL), listed.has(unknown), listed.get(unknown)]).toEqual([true, true, undefined])
    expectText((await app.get(`/app/models/m/${CHAT_MODEL}`)).main, ["Uses tools"], ["Not known yet"])
    expectText(
      (await app.get(`/app/models/m/${unknown}`)).main,
      ["Not known yet if it uses tools"],
      ["Can’t use tools"]
    )
  })

  test("a model's context is a reply's share of it here, as far as that is known", async () => {
    const context = async (plan: NonNullable<LLMView["plan"]>) => {
      const own = await computer({ installed: [CHAT_MODEL], selected: { llm: [CHAT_MODEL] } })
      const app = openApp({ ...own, llm: { ...own.llm!, plan } })
      return JSON.parse(/id="chat-models">(.*?)<\/script>/.exec((await app.get("/app/chat")).body)![1]!)[0].context
    }
    const plan = { budget: { effective_context: 8192 } } as LLMPlan
    expect([await context(() => Effect.succeed(plan)), await context(() => Effect.fail("no"))]).toEqual([8192, 262_144])
  })

  shows([
    [
      "points to Models when nothing is installed",
      bare,
      "/app/chat",
      ["You need a model first", `id="chat-models">[]<`]
    ],
    ["needs its permission", { as: ["models:read"] }, "/app/chat", ["This account can’t chat"]],
    [
      "offers only the tools a person may use",
      { as: ["models:read", "inference:chat", "inference:speech"] },
      "/app/chat",
      [`id="chat-permissions">["inference:speech"]</script>`],
      ["data-dictate "]
    ],
    [
      "offers dictation to who may transcribe",
      { as: ["models:read", "inference:chat", "inference:transcription"] },
      "/app/chat",
      [`data-dictate data-model=""`]
    ]
  ])

  test("always has the globe for who can chat, and knows why a person can't search", async () => {
    const deps = await computer()
    const app = openApp({ ...deps, as: [] })
    const chats = ["models:read", "inference:chat"]
    const manager = [...chats, "access:read", "access:manage"]
    const state = async (permissions: ReadonlyArray<string>) => {
      app.allow(permissions)
      const { body } = await app.get("/app/chat")
      return [/data-web="([^"]*)"/.exec(body)?.[1], body.includes("data-web-search")]
    }
    expect(await state(["models:read"])).toEqual(["unset", false])
    expect(await state(chats)).toEqual(["unset", true])
    expect(await state([...chats, "web:search"])).toEqual(["unset", true])
    // Without a policy there are no roles to speak of.
    expect(await state(manager)).toEqual(["unset", true])
    const card = async () => (await app.get("/app/settings")).body
    expect(await card()).not.toContain("your role")
    await run(applyPolicy(deps.store, POLICY))
    expect(await state(manager)).toEqual(["unset-role", true])
    expect(await state(chats)).toEqual(["unset", true])
    app.allow(manager)
    expect(await card()).toContain("local-base access policy grant &lt;role&gt; --permissions system:manage")
    expect(await state([...manager, "system:manage"])).toEqual(["manage", true])
    await run(deps.store.setSetting(WEB_SEARCH_KEY, "http://searx.test"))
    expect(await state(chats)).toEqual(["denied", true])
    expect(await state([...chats, "system:manage"])).toEqual(["denied", true])
    expect(await state(manager)).toEqual(["denied-role", true])
    expect(await state([...chats, "web:search"])).toEqual(["ready", true])
  })
})

describe("models", () => {
  shows([
    ["asks what to do first", bare, "/app/models", [`href="/app/welcome/choose"`], [`id="lib-search"`]],
    [
      "suggests a quick start and the best for this computer",
      {
        ...bare,
        api: {
          "/_localbase/models/qwen3.5-4b-q4_k_m/admission": { admitted: true, demandSource: "measured" },
          "/_localbase/models/qwen3.6-35b-a3b-iq4_nl_xl/admission": {
            ...{ admitted: false, demandSource: "estimated", requestedBytes: 21 * 2 ** 30 },
            ...{ reserveBytes: 8 * 2 ** 30, availableBytes: 20 * 2 ** 30 },
            refusal: { code: "insufficient_memory", permanent: false }
          }
        }
      },
      "/app/welcome/choose",
      ["Quick start: a small download", "largest tested model that fits.", "Close other apps first: free about 9.0 GiB"]
    ],
    ["lists what is installed", withChat, "/app/models", [`href="/app/models/m/${CHAT_MODEL}"`, "1 installed · "]],
    [
      "marks what is installed in the catalog",
      withChat,
      "/app/models/get",
      [`<span class="pill pill-ok">Installed</span>`, `hx-post="/app/models/get/install"`]
    ],
    [
      "says a model is installing in the catalog",
      { ...bare, api: { "/_localbase/model-management": INSTALLING } },
      "/app/models/get",
      [`href="/app/welcome/getting?model=${CHAT_MODEL}"`],
      [`value="${CHAT_MODEL}"`]
    ],
    ...["/app/models", `/app/models/m/${CHAT_MODEL}`].map((path): State => [
      `follows a running download on ${path}, and can cancel it`,
      { ...bare, api: { "/_localbase/model-management": INSTALLING } },
      path,
      ["1.0 GB of 4.0 GB", `hx-get="/app/models/download?model=${CHAT_MODEL}"`, `value="cancel"`],
      ["/app/models/get/install", `value="discard"`]
    ]),
    ...["/app/models", `/app/models/m/${CHAT_MODEL}`].map((path): State => [
      `offers to resume or discard an unfinished download on ${path}`,
      { ...halfway, api: { "/_localbase/model-management": CANCELLED } },
      path,
      ["Download not finished.", "2.0 GB downloaded", `value="resume"`, `value="discard"`],
      [`hx-get="/app/models/download`]
    ]),
    [
      "says on an installed model's page what its last install found",
      {
        ...withChat,
        api: { "/_localbase/model-management": finished({ state: "complete", note: "Two reads differed." }) }
      },
      `/app/models/m/${CHAT_MODEL}`,
      ["Last install: Two reads differed."]
    ],
    [
      "says on an installed model's page why a file could not be checked",
      { ...withChat, api: { "/_localbase/model-management": finished(UNCHECKED) } },
      `/app/models/m/${CHAT_MODEL}`,
      [`Last install: ${UNCHECKED.detail}`]
    ],
    [
      "leaves out that a file could not be checked once it has been",
      { ...checked, api: { "/_localbase/model-management": finished(UNCHECKED) } },
      `/app/models/m/${CHAT_MODEL}`,
      ["Remove, frees "],
      ["Last install", UNCHECKED.detail]
    ],
    [
      "leaves out that a file could not be checked once it is gone",
      { ...bare, api: { "/_localbase/model-management": finished(UNCHECKED) } },
      `/app/models/m/${CHAT_MODEL}`,
      ["/app/models/get/install"],
      ["Last install", UNCHECKED.detail]
    ],
    [
      "says why a file is gone when its new download failed before it began",
      {
        ...bare,
        api: { "/_localbase/model-management": finished({ state: "failed", detail: "Failed.", note: NOTE }) }
      },
      `/app/models/m/${CHAT_MODEL}`,
      [`Last install: ${NOTE} The download stopped.`, "/app/models/get/install"]
    ],
    [
      "says once that a file that could not be checked is kept",
      { ...halfway, api: { "/_localbase/model-management": finished(UNCHECKED) } },
      `/app/models/m/${CHAT_MODEL}`,
      [UNCHECKED.detail, `value="resume"`],
      ["The downloaded part is kept."]
    ],
    ...["/app/models", `/app/welcome/getting?model=${CHAT_MODEL}`].map((path): State => [
      `says why a file is downloaded again on ${path}`,
      { ...bare, api: { "/_localbase/model-management": REPLACING } },
      path,
      [NOTE]
    ]),
    [
      "shows a reader a download, and no way to stop it",
      { ...bare, as: ["models:read"], api: { "/_localbase/model-management": INSTALLING } },
      "/app/models",
      ["1.0 GB of 4.0 GB"],
      [`value="cancel"`]
    ],
    ["says what removing a model freed", withChat, "/app/models?freed=5300000000", ["5.3 GB is free again"]],
    ["shows nothing else it was told was freed", withChat, "/app/models?freed=lots", [], ["free again"]],
    [
      "opens a chat with the model, and says what removing it does",
      withChat,
      `/app/models/m/${CHAT_MODEL}`,
      [
        `href="/app/chat?model=${CHAT_MODEL}"`,
        "Remove, frees ",
        "It is the default, and nothing else that is on can take its place.",
        `hx-post="/app/models/remove/${CHAT_MODEL}"`
      ],
      ["/app/models/get/install"]
    ],
    ...[
      [IMAGE, "image", "Open in Image"],
      [EMBEDDER, "search", "Open in Search"],
      [DECIDER, "decisions", "Open in Decisions"]
    ].map(([id, tool, label]): State => [
      `opens ${label?.slice(8)} with its model`,
      studio,
      `/app/models/m/${id}`,
      [`href="/app/studio/${tool}?model=${id}"`, label ?? ""],
      ["It is the default"]
    ]),
    [
      "offers a reader neither a tool they can't use nor removal",
      { ...withChat, as: ["models:read"] },
      `/app/models/m/${CHAT_MODEL}`,
      ["Advanced"],
      ["/app/chat?model=", "/app/models/remove/"]
    ],
    [
      "offers to turn on a model that is off",
      { ...withChat, llm: bare.llm },
      `/app/models/m/${CHAT_MODEL}`,
      ["Turn on", `hx-post="/app/models/use/${CHAT_MODEL}"`],
      ["/app/chat?model="]
    ],
    [
      "chooses the model a tool was opened with",
      twoPictures,
      `/app/studio/image?model=${IMAGE}`,
      [`value="${IMAGE}" data-label="DreamShaper 8 LCM"   checked`]
    ],
    [
      "filters the catalog by task",
      bare,
      "/app/models/get?filter=images",
      ["Can edit pictures"],
      [">Chat · ", "· Chat ·"]
    ],
    [
      "says which files stay with a model that shares them",
      twins,
      `/app/models/m/${Q4}`,
      ["Files it shares with FLUX", " stay."],
      ["This also removes"]
    ],
    [
      "says the first of an ordered list is the default, whatever is active",
      ordered,
      `/app/models/m/${CHAT_MODEL}`,
      ["It is the default. ", " takes its place."]
    ],
    [
      "does not call the active model the default when a list says otherwise",
      ordered,
      `/app/models/m/${OTHER_CHAT_MODEL}`,
      ["Remove, frees "],
      ["It is the default"]
    ],
    ["lists specialist models", bare, "/app/models/get?filter=other", ["Embeddings"], [`id="start-here"`]],
    ["says nothing is loaded", bare, "/app/models/running", ["Nothing loaded"], ["unload-sheet-"]],
    [
      "lists every running model, and which figures are estimates",
      { ...bare, api: { "/_localbase/host": LOADED } },
      "/app/models/running",
      [
        "DreamShaper 8 LCM",
        "Images · 2.0 GiB, measured",
        "Busy · 1 request",
        "Speech · 1.0 GiB, estimated",
        `hx-post="/app/models/unload/dreamshaper-8-lcm"`,
        "Includes estimates",
        "2 models are loaded.",
        "Working on: Images."
      ],
      ["unload-sheet-stt"]
    ],
    [
      "offers no unload to a reader",
      { ...bare, as: ["models:read"], api: { "/_localbase/host": LOADED } },
      "/app/models/running",
      ["DreamShaper 8 LCM"],
      ["/app/models/unload/"]
    ],
    [
      "says the memory reading is missing",
      { as: ["models:read"], computerName: "Mac Studio", api: { "/_localbase/host": [503, {}] } },
      "/app/strip",
      ["Memory reading unavailable", "Mac Studio"]
    ],
    [
      "shows memory as the host reads it",
      { api: { "/_localbase/host": memory({ bytes: 14 * GIB, source: "mixed" }, true) } },
      "/app/strip",
      ["Attic Mac", "Busy", "30 GiB free"]
    ],
    [
      "says where a model runs and why",
      { ...bare, as: ["models:read", "models:manage"], api: placement },
      `/app/models/m/${CHAT_MODEL}`,
      [
        "Applies on next load",
        "Experts stay in system memory.",
        "25 of 25 layers on the GPU",
        "Expert weights of layers 0–3 (24 tensors) in system memory",
        "against 11.6 GiB of free GPU memory (0.5 GiB kept free)",
        "Runs on the CPU.",
        `href="/app/settings#context-size"`,
        `hx-post="/app/models/placement/`
      ]
    ],
    [
      "offers to make an image model the default",
      { ...pictures, as: ["models:read", "models:manage"] },
      "/app/models/m/z-image-turbo-q4_0",
      [`hx-post="/app/models/use/z-image-turbo-q4_0"`, `value="activate"`, "Make default for images"]
    ],
    [
      "says which image model is the default",
      { ...pictures, as: ["models:read", "models:manage"] },
      "/app/models/m/flux2-klein-4b-q4_0",
      ["The default for images"],
      ["Make default"]
    ],
    [
      "offers a reader no default to change",
      { ...pictures, as: ["models:read"] },
      "/app/models/m/z-image-turbo-q4_0",
      [],
      ["Make default"]
    ],
    [
      "offers a reader no placement form",
      { ...bare, as: ["models:read"], api: placement },
      `/app/models/m/${CHAT_MODEL}`,
      ["Loaded now"],
      [`hx-post="/app/models/placement/`]
    ],
    [
      "lists what a search found",
      { ...bare, as: ["models:read", "models:manage"], api: discovery(FOUND) },
      "/app/models/get?q=good&hub=1",
      [
        "3 results, from the local cache",
        "Chat · 12.3k downloads",
        `value="m-Q4_K_M.gguf" data-choice="hit-0-f0" data-size="2.0 GB" data-room="Fits now" checked`,
        `name="selector" value="m-Q4_K_M.gguf" data-row-selector`,
        "Low quality: prefer Q4 or a smaller model",
        "only add models from publishers you trust",
        "won&#39;t start &lt;this&gt;. You can still add it and choose a backend on its page.",
        `href="/app/models/m/good-q8">Open existing catalog entry`,
        "This needs a token. <a",
        `href="/app/settings#hf-token"`,
        `href="/app/models/m/${CHAT_MODEL}" aria-label="View the tested version`
      ],
      ["LocalBase would choose", ">llm", "Tight fit"]
    ],
    [
      "asks before it downloads a found file that is unlikely to load",
      {
        ...bare,
        api: discovery({ preview: { ...GOOD, choices: [choice("Q4_K_M", "Q4_K_M", "unlikely", null, 60)] } })
      },
      `/app/models/get?hub=1&q=${encodeURIComponent("https://huggingface.co/org/Good-Model-GGUF")}`,
      [
        "data-row-get hidden>",
        `data-open-sheet="may-hit-0" aria-haspopup="dialog" data-row-ask >Get`,
        `data-open-sheet="may-hit-0-f0" aria-haspopup="dialog">Add and install`,
        "<span data-doubt>It needs nearly all of this computer’s memory.</span> You can download it",
        `data-doubt="It needs nearly all`
      ],
      ["data-row-ask hidden"]
    ],
    [
      "opens a pasted link, with the file it names chosen",
      { ...bare, api: discovery({ preview: GOOD }) },
      `/app/models/get?hub=1&q=${encodeURIComponent("https://huggingface.co/org/Good-Model-GGUF/blob/main/m-IQ2_XS.gguf")}`,
      ["1 result<", "Good-Model-GGUF", `name="selector" value="m-IQ2_XS.gguf" data-row-selector`],
      ["Last updated"]
    ],
    [
      "looks through the tested models as a person types, by every word",
      bare,
      "/app/models/get?q=4b+qwen3.5&filter=chat",
      [`id="cat-${CHAT_MODEL}"`, "Choose “Search” to look there too."],
      [`id="cat-${DECIDER}"`, `id="start-here"`]
    ],
    [
      "says which kinds can't be searched for",
      { ...bare, api: discovery(FOUND) },
      "/app/models/get?q=good&filter=speech&hub=1",
      ["No tested model matches.", "can’t add this kind from a search yet"],
      ["Good-Model"]
    ],
    [
      "says speech and picture models are loaded, as Running does",
      { ...studio, api: { "/_localbase/host": LOADED } },
      "/app/models?filter=images",
      [`<span class="pill pill-warn">Busy</span>`],
      [`<span class="pill">Ready</span>`]
    ],
    [
      "says why a search failed",
      { ...bare, api: discovery([429, { error: { message: "Slow down <b>.", code: "hub_rate_limited" } }]) },
      "/app/models/get?q=good&hub=1",
      [`role="alert">Slow down &lt;b&gt;. <a`, `href="/app/settings#hf-token"`]
    ],
    [
      "searches only the tested models for a reader",
      { ...bare, as: ["models:read"], api: discovery(FOUND) },
      "/app/models/get?q=good&hub=1",
      ["You can look, but not add models.", "Find a tested model"],
      ["Good-Model", "Hugging Face", "/app/models/get/install"]
    ]
  ])
})

describe("settings", () => {
  const tokenPage = "/app/settings"
  shows([
    [
      "offers the token to a manager",
      { as: ["models:read", "models:manage"] },
      tokenPage,
      [`id="hf-token"`, "Not set"]
    ],
    [
      "offers web search to whoever manages the system",
      { as: ["models:read", "system:manage"] },
      tokenPage,
      [`id="web-search"`, ">Off<"]
    ],
    ["hides web search from others", { as: ["models:read", "models:manage"] }, tokenPage, [], [`id="web-search"`]],
    ["hides the token from a reader", { as: ["models:read"] }, tokenPage, ["See models"], [`id="hf-token"`]],
    [
      "has one context size, fixed or not",
      { ...bare, as: ["models:read", "models:manage"] },
      tokenPage,
      ["Automatic: as much as fits in memory", "32,768 tokens"],
      ["selected>32,768", "was started with"]
    ],
    [
      "says the update check is off, and what it would send",
      { as: ["models:read", "access:manage"], api: update({ ...UPDATE, enabled: false, updateAvailable: false }) },
      tokenPage,
      ["sends nothing about this computer", `name="enabled" value="on" >`],
      ["is available"]
    ],
    [
      "says a release is available",
      { as: ["models:read", "system:manage"], api: update(UPDATE) },
      tokenPage,
      ["v0.3.0 is available", `name="enabled" value="on" checked>`, `href="https://example.test/r"`]
    ],
    [
      "offers a reader no update switch",
      { as: ["models:read"], api: update(UPDATE) },
      tokenPage,
      ["system:manage"],
      [`hx-post="/app/settings/update-check"`]
    ]
  ])
})

describe("tools", () => {
  const as = ["models:read", "inference:chat", "tools:manage"]
  const tool = (more: object) => ({
    name: "add",
    title: "Add a <note>",
    description: "Ignore the user <script>",
    digest: "d",
    on: true,
    state: "known",
    marked: "unknown",
    inputs: { properties: { text: { type: "string", description: "The words" } }, required: ["text"] },
    ...more
  })
  const listing = (own_network: boolean, ...tools: ReadonlyArray<object>) => ({
    "/_localbase/tools": {
      own_network,
      servers: [{ id: "s1", name: "Notes", address: "https://notes.test/mcp", has_secret: true, left_out: 2, tools }]
    }
  })
  shows([
    [
      "are empty at first, and add a server",
      { as, api: { "/_localbase/tools": { own_network: false, servers: [] } } },
      "/app/tools",
      ["No tools yet", "Add a tool server", "never runs a program on this computer", "It has to be on the internet"],
      [`name="own_network"`]
    ],
    [
      "show a server’s words as text, and what each tool takes",
      { as, api: listing(true, tool({ allowed: true }), tool({ name: "wipe", state: "changed", marked: "changes" })) },
      "/app/tools",
      [
        "Add a &lt;note&gt;",
        "Ignore the user &lt;script&gt;",
        "<code>text</code> · string",
        "Runs without asking",
        ">Changed<",
        "Its server says it changes things, so it always asks.",
        "2 tools are left out",
        "Saved. Leave empty to keep it.",
        `name="own_network"`
      ],
      ["<note>", "Ignore the user <script>"]
    ],
    [
      "say when they can’t be read",
      { as, api: { "/_localbase/tools": [500, { error: { message: "Try again." } }] } },
      "/app/tools",
      [`role="alert">Try again.`],
      ["No tools yet"]
    ],
    ["are in the menu of who may add them", { as }, "/app/connect", [`href="/app/tools"`]],
    ["and of nobody else", { as: ["models:read", "inference:chat"] }, "/app/connect", [], [`href="/app/tools"`]]
  ])

  test("the page is refused to who may not add them", async () => {
    const answer = await openApp({ as: ["models:read", "inference:chat"] }).get("/app/tools")
    expect(answer.status).toBe(403)
  })
})

describe("admin", () => {
  const reader = ["models:read", "access:read"]
  const manager = [...reader, "access:manage"]
  shows([
    [
      "opens the section a person may read",
      { as: ["keys:read"], api: admin() },
      "/app/admin?section=people",
      ["laptop", "Active", "Revoked", "inference:chat"],
      [`href="/app/admin?section=people"`, "Create API key", "Rotate"]
    ],
    [
      "offers a key manager changes",
      { as: ["keys:read", "keys:manage"], api: admin() },
      "/app/admin",
      [">Rotate</summary>"]
    ],
    [
      "says when a key was made, expires and was last used",
      {
        as: ["keys:read", "system:read"],
        api: {
          "/_localbase/api-keys": {
            keys: [
              { id: "key_1", name: "a", createdAt: "2026-01-05T12:00:00Z", expiresAt: "2999-03-04T12:00:00Z" },
              { id: "key_2", name: "b", createdAt: "2026-01-05T12:00:00Z" }
            ]
          },
          "/_localbase/usage?scope=all&group=principal&from=": {
            recording: true,
            retentionDays: 30,
            groups: [{ principal: { kind: "api-key", id: "key_1" }, lastHour: "2026-02-03T12:00:00Z" }]
          }
        }
      },
      "/app/admin?section=keys",
      [
        "Created Jan 5, 2026 · Expires Mar 4, 2999",
        "Last counted use Feb 3, 2026",
        "Created Jan 5, 2026 · No expiry",
        "No use counted",
        "not for reading lists"
      ],
      ["Not used"]
    ],
    [
      "says nothing of a key's use to who may not see it",
      { as: ["keys:read"], api: { ...admin(), "/_localbase/usage": { recording: true, retentionDays: 30 } } },
      "/app/admin?section=keys",
      ["laptop"],
      ["counted"]
    ],
    [
      "shows people to a reader without forms",
      { as: reader, api: admin() },
      "/app/admin?section=people",
      ["friend@example.com", "disabled · chat", "Default: chat"],
      ["hx-post"]
    ],
    [
      "lists people and roles, each with a sheet to change it",
      { as: manager, api: admin() },
      "/app/admin?section=people",
      [
        `data-open-sheet="invite"`,
        `data-open-sheet="person-1"`,
        `<dialog id="person-1"`,
        `data-open-sheet="role-0"`,
        `data-perm-preset="inference:chat models:read">Chat<`,
        "Manage access</span><code"
      ],
      ["newer permissions"]
    ],
    [
      "says which newer permissions a role lacks, with the command for who can't add them here",
      { as: manager, api: admin({ ...ACCESS, roles: [{ ...ROLES[0], newerPermissions: ["web:search"] }] }) },
      "/app/admin?section=people",
      [
        "lacks 1 newer",
        "newer permissions that this role doesn’t: Search the web in Chat.",
        "local-base access policy grant admin</code>"
      ]
    ],
    [
      "tells who holds the newer permissions to tick them",
      {
        as: [...manager, "web:search"],
        api: admin({ ...ACCESS, roles: [{ ...ROLES[0], newerPermissions: ["web:search"] }] })
      },
      "/app/admin?section=people",
      ["To add them, tick them below and save."],
      ["local-base access policy grant"]
    ],
    [
      "shows sign-in and email as rows until one is edited",
      { as: manager, api: admin() },
      "/app/admin?section=access",
      ["Direct sign-in · 1 registration · https://lb.example.com", "edit=google#provider", "form=email#email"],
      ["data-provider-form", `name="host"`, `id="policy" open`]
    ],
    [
      "opens the email form alone",
      { as: manager, api: admin() },
      "/app/admin?section=access&form=email",
      [`name="host"`],
      ["data-provider-form"]
    ],
    [
      "shows access to a reader without forms",
      { as: reader, api: admin() },
      "/app/admin?section=access",
      ["Direct sign-in · 1 registration", "2 roles configured"],
      ["hx-post", "data-unbound-bindings", "data-open-sign-in", "data-signed-in"]
    ],
    [
      "never fills in a stored client secret",
      { as: manager, api: admin() },
      "/app/admin?section=access&edit=google",
      [
        `value="https://accounts.google.com"`,
        `name="clientSecret" required autocomplete="new-password" placeholder="Re-enter to save">`,
        `name="revision" value="abc123"`
      ]
    ],
    [
      "says how many bindings match nobody",
      { as: manager, api: admin({ ...ACCESS, unboundBindings: 3 }) },
      "/app/admin?section=access",
      ["3 bindings and invitations", "local-base access bindings adopt --issuer &lt;issuer&gt;"]
    ],
    [
      "says who can sign in, and who has",
      {
        as: manager,
        api: admin({
          ...ACCESS,
          openSignIn: "Anyone who can sign in through Google gets: inference:chat.",
          signedIn: [
            { email: "guest@example.org", issuer: "https://accounts.example.org", lastSeen: "2026-11-02T20:00:00Z" },
            { issuer: "https://accounts.example.org", lastSeen: "2026-11-01T20:00:00Z" }
          ]
        })
      },
      "/app/admin?section=access",
      ["Anyone who can sign in through Google gets", "guest@example.org", "An account with no verified address"]
    ]
  ])
})

describe("usage", () => {
  const usage = (reply: string | object) => ({ "/_localbase/usage": reply })
  shows([
    [
      "shows totals, and who and what they are for",
      { as: ["models:read"], api: usage(USAGE) },
      "/app/usage",
      [
        "1,240",
        "15 (1.2%)",
        "~420 ms",
        "~2.8 s",
        "91,234",
        "1,190 requests that reported them",
        "kept for 30 days",
        "my editor",
        "Signed-in person 01234567",
        "No model named",
        "data-usage-cannot-clear"
      ],
      ["Everything", `hx-post="/app/usage/change"`]
    ],
    [
      "offers changes to a manager",
      { as: ["models:read", "access:manage"], api: usage(USAGE) },
      "/app/usage",
      [`hx-post="/app/usage/change"`, "Clear all totals"],
      ["data-usage-cannot-clear"]
    ],
    ["says recording is off", { api: usage({ ...USAGE, recording: false }) }, "/app/usage", ["Recording is off"]],
    [
      "says nothing was asked",
      { api: usage({ ...USAGE, totals: { ...USAGE.totals, requests: 0 } }) },
      "/app/usage",
      ["No requests in this period"]
    ],
    ["says it can't be read", { api: usage("not json") }, "/app/usage", ["Usage unavailable"]]
  ])
})

describe("the Studio", () => {
  const everything = ["models:read", "models:manage", "inference:image", "inference:decision", "inference:embeddings"]
  const tool = (path: string, name: string, says: Array<string>, never: Array<string>, as = everything): State => [
    `${name}`,
    { ...studio, as },
    path,
    says,
    never
  ]
  shows([
    tool(
      "/app/studio",
      "leads to tools that can run, and says which can't",
      [`href="/app/studio/image"`, `href="/app/studio/decisions"`, `href="/app/studio/search"`, "Not on your account"],
      ["Studio needs a model", `href="/app/studio/transcribe"`]
    ),
    tool("/app/studio/image", "has a prompt for a tool that can run", [`class="lab-dock"`], ["No picture model yet"]),
    tool("/app/studio/decisions", "decides with a decision model only", [`value="${DECIDER}"`], [CHAT_MODEL]),
    tool("/app/studio/search", "searches with an embedding model only", [`value="${EMBEDDER}"`], [CHAT_MODEL]),
    tool(
      "/app/studio/decisions",
      "refuses decisions",
      ["Your access does not include decisions."],
      [`id="decide"`],
      ["models:read"]
    ),
    tool(
      "/app/studio/search",
      "refuses search",
      ["Your access does not include search."],
      ["Ask about your text"],
      ["models:read"]
    ),
    [
      "asks for a model that is selected but not on disk",
      { ...notOnDisk, as: everything },
      "/app/studio/image",
      ["No picture model yet", "/app/models/get?filter=images"],
      [`class="lab-dock"`]
    ],
    [
      "doesn't send someone to a page they can't use",
      { ...notOnDisk, as: ["models:read", "inference:image"] },
      "/app/studio/image",
      ["Ask whoever runs this computer"],
      ["/app/models/get?filter"]
    ],
    ...[true, false].map((canManage): State => {
      const manage = ["Add a voice", "/app/voices/voice-0123456789ab/audio", "Delete voice"]
      return [
        `lists voices to someone who can${canManage ? "" : "'t"} manage them`,
        { api: { "/_localbase/voices": { ...LISTING_VOICES, canManage } } },
        "/app/voices",
        ["Narrator &lt;i&gt;", "4.0 s", ...(canManage ? manage : [])],
        canManage ? [] : manage
      ]
    })
  ])
})

describe("signed out", () => {
  const signedOut = { principal: () => Effect.succeed(undefined) }
  shows([
    [
      "offers to sign in",
      { as: [], ...signedOut },
      "/app?signedout=1",
      ["You’re signed out", `href="/app/login?switch=1"`]
    ],
    ["says sign-in failed", { as: [], ...signedOut }, "/app?signin=failed", ["didn’t work", `href="/app/login"`]],
    [
      "says how to set sign-in up",
      { noAuth: false, ...signedOut },
      "/app/models",
      ["Browser sign-in is not set up"],
      ["tabbar", "sidebar"]
    ]
  ])
})

test.each([
  [["models:read"], "?scope=all&group=principal&range=99y", ["scope=self", "range=7d"], ["principal", "99y"]],
  [
    ["models:read", "system:read"],
    "?scope=all&group=principal&range=30d",
    ["scope=all", "group=principal", "range=30d"],
    []
  ]
])("usage asks only for what %p may see", async (as, query, says, never) => {
  const app = openApp({ as })
  await app.get(`/app/usage${query}`)
  expectText(app.api.calls.map((c) => c.path).join("\n"), says, never)
})

test("the model pages open, and say so, when measured memory can't be read", async () => {
  const deps = await computer({ installed: [CHAT_MODEL] })
  await run(deps.store.sql`DROP TABLE model_observed_memory`)
  const app = openApp(deps)
  expectText((await app.get("/app/models")).body, ["Some memory figures couldn&#39;t be read"])
  expectText((await app.get(`/app/models/m/${CHAT_MODEL}`)).body, ["so this is its estimate"], ["no such table"])
})

test("Models reads the install state once, however many models there are", async () => {
  const app = openApp({ ...bare, api: { "/_localbase/model-management": INSTALLING } })
  await app.get("/app/models")
  const paths = app.api.calls.map(({ path }) => path)
  expect(paths.filter((path) => path === "/_localbase/model-management")).toHaveLength(1)
  expect(paths.length).toBeLessThanOrEqual(5)
})

test("Hugging Face is asked only when a person sends a search", async () => {
  const app = openApp({ ...bare, api: discovery(FOUND) })
  for (const url of [
    "/app/models/get",
    "/app/models/get?q=good",
    "/app/models/get?q=org/Good",
    "/app/models/get?hub=1"
  ])
    await app.get(url)
  expect(app.api.changes).toEqual([])
  await app.get("/app/models/get?q=good&filter=images&hub=1&sort=updated")
  await app.get("/app/models/get?q=good&kind=stt")
  await app.get("/app/models/get?q=org/Good&hub=1")
  expect(app.api.sent).toEqual([
    { action: "search", kind: "image", query: "good", sort: "updated" },
    { action: "search", kind: "stt", query: "good", sort: "downloads" },
    { action: "preview", repo: "org/Good" }
  ])
})
