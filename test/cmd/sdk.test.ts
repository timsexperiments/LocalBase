// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
import { join } from "node:path"
import { test, expect } from "bun:test"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import {
  generateText,
  streamText,
  generateImage,
  embedMany,
  transcribe,
  generateSpeech,
  experimental_decide,
  Output,
  tool
} from "ai"
import OpenAI from "openai"
import { z } from "zod"
import { start, CHAT_SMALL, EMBEDDING, STT, TTS, IMAGE, DECISION, EDIT } from "./lab.ts"
import { wav } from "../fixture.ts"
import { clients } from "../../src/connect/Connect.ts"
import { sandbox } from "./harness.ts"

const box = sandbox()
test("AI SDK and OpenAI clients use a real gateway with isolated fixture runtimes", async () => {
  const g = await start(box.path(), { edit: true })
  try {
    const opts = { baseURL: g.base + "/v1", apiKey: g.keys.user }
    const snippet = clients({ baseURL: opts.baseURL, model: CHAT_SMALL })
      .find((c) => c.id === "ai-sdk")!
      .snippets.find((s) => s.main)!
    const example = Bun.spawn([process.execPath, "-e", snippet.text], {
      cwd: join(import.meta.dir, "../.."),
      env: { PATH: process.env.PATH, HOME: box.dir, LOCALBASE_API_KEY: opts.apiKey },
      stdout: "pipe",
      stderr: "pipe"
    })
    expect(await example.exited).toBe(0)
    expect(await new Response(example.stdout).text()).toContain("hello")
    const p = createOpenAI(opts)
    const compatible = createOpenAICompatible({ ...opts, name: "localbase" })
    const client = new OpenAI({ ...opts, maxRetries: 0 })
    expect((await client.models.list()).data.some((m) => m.id === CHAT_SMALL)).toBe(true)
    expect((await client.models.retrieve(CHAT_SMALL)).id).toBe(CHAT_SMALL)
    for (const model of [p(CHAT_SMALL), p.chat(CHAT_SMALL), compatible(CHAT_SMALL)]) {
      const args = { model, prompt: "hello", maxRetries: 0 }
      expect((await generateText(args)).text).toContain("hello")
      expect(await streamText(args).text).toContain("hello")
    }
    const structured = await generateText({
      model: p(CHAT_SMALL),
      prompt: 'fake:reply {"id":"ok"}',
      output: Output.object({ schema: z.object({ id: z.string() }) }),
      maxRetries: 0
    })
    expect(structured.output.id).toBe("ok")
    expect(
      (
        await generateText({
          model: p(CHAT_SMALL),
          prompt: "hello",
          tools: { ping: tool({ inputSchema: z.object({ id: z.string() }) }) },
          maxRetries: 0
        })
      ).text
    ).toContain("hello")
    const vectors = await embedMany({ model: p.embedding(EMBEDDING), values: ["hello", "there"], maxRetries: 0 })
    expect(vectors.embeddings.length).toBe(2)
    const decoded = await client.embeddings.create({ model: EMBEDDING, input: "hello" })
    expect(decoded.data[0]?.embedding).toEqual(vectors.embeddings[0]!.map(Math.fround))
    const decisions = await experimental_decide({
      model: p.decisionModel(DECISION),
      state: "Test",
      questions: {
        ok: { type: "boolean", instructions: "yes?" },
        priority: { type: "choice", criteria: { a: "high", b: "low" } },
        score: { type: "score", criteria: ["low", "high"] }
      },
      maxRetries: 0
    })
    expect(decisions.answers.ok.probability).toBe(0.5)
    expect(decisions.answers.priority.choice).toBe("a")
    expect(decisions.answers.score.score).toBeCloseTo(0.09)
    const named = await client.decisions.create({
      model: DECISION,
      input: "test",
      questions: [{ type: "predicate", instructions: "Is this a test?" }]
    })
    expect(named.answers[0]).toMatchObject({ type: "predicate", name: null, probability: 0.5 })
    const jev = await fetch(opts.baseURL + "/systemone", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + opts.apiKey },
      body: JSON.stringify({
        model: DECISION,
        state: "Test",
        questions: { ok: { type: "noul", instructions: "yes?" } }
      })
    })
    expect(((await jev.json()) as { answers: { ok: { noul: number } } }).answers.ok.noul).toBe(0.5)
    const image = await generateImage({ model: p.image(IMAGE), prompt: "house", size: "512x512", maxRetries: 0 })
    expect(image.image.mediaType).toBe("image/png")
    const edited = await generateImage({
      model: p.image(EDIT),
      prompt: { text: "a red house", images: [image.image.uint8Array] },
      size: "512x512",
      maxRetries: 0
    })
    expect(edited.image.mediaType).toBe("image/png")
    const audio = await generateSpeech({
      model: p.speech(TTS),
      text: "hello",
      voice: "default",
      outputFormat: "wav",
      maxRetries: 0
    })
    expect(audio.audio.mediaType).toBe("audio/wav")
    const transcript = await transcribe({ model: p.transcription(STT), audio: wav(16000), maxRetries: 0 })
    expect(transcript.text.length).toBeGreaterThan(0)
    const translation = await client.audio.translations.create({
      model: STT,
      file: new File([wav(16000)], "clip.wav", { type: "audio/wav" })
    })
    expect(translation.text.length).toBeGreaterThan(0)
  } finally {
    await g.stop()
  }
}, 120000)
