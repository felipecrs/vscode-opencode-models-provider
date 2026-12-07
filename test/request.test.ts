import assert from "node:assert/strict"
import * as vscode from "vscode"
import { buildRequest, requestOptions } from "../src/request"
import { info, message, ref } from "./helpers"

const options = { toolMode: vscode.LanguageModelChatToolMode.Auto } as vscode.ProvideLanguageModelChatResponseOptions
const extras = (patch: { options?: Record<string, any>; headers?: Record<string, string>; generation?: Record<string, number | undefined> }) => ({
  options: {},
  headers: {},
  generation: {},
  ...patch,
})
const build = (r: ReturnType<typeof ref>, hook?: ReturnType<typeof extras>) =>
  buildRequest(info(r), [message("hi")], options, undefined, hook)

suite("request building with plugin hooks", () => {
  test("moves the cache key to the raw body for chat-completions providers", () => {
    const request = build(ref(), extras({ options: { prompt_cache_key: "ses_1", other: 1 } }))
    assert.deepEqual(request.http?.body, { prompt_cache_key: "ses_1" })
    assert.deepEqual(request.providerOptions, { openai: { other: 1 } })
  })

  test("sends only the body overlay when the cache key is the sole option", () => {
    const request = build(ref(), extras({ options: { prompt_cache_key: "ses_1" } }))
    assert.deepEqual(request.http?.body, { prompt_cache_key: "ses_1" })
    assert.equal(request.providerOptions, undefined)
  })

  test("keeps the reasoning effort overlay next to the cache key", () => {
    const request = build(ref(), extras({ options: { reasoningEffort: "max", prompt_cache_key: "ses_1" } }))
    assert.deepEqual(request.http?.body, { reasoning_effort: "max", prompt_cache_key: "ses_1" })
  })

  test("leaves the cache key alone for providers outside the chat family", () => {
    const request = build(ref({ npm: "@ai-sdk/anthropic" }), extras({ options: { prompt_cache_key: "ses_1" } }))
    assert.equal(request.http?.body, undefined)
    assert.deepEqual(request.providerOptions, { anthropic: { prompt_cache_key: "ses_1" } })
  })

  test("applies hook generation parameters over VS Code's", () => {
    const request = build(ref(), extras({ generation: { temperature: 0.3, maxOutputTokens: 100 } }))
    assert.equal(request.generation?.temperature, 0.3)
    assert.equal(request.generation?.maxTokens, 100)
  })

  test("builds the same request without hooks", () => {
    const request = build(ref({ modelOptions: { reasoningEffort: "high" } }))
    assert.equal(request.http, undefined)
    assert.deepEqual(request.providerOptions, { openai: { reasoningEffort: "high" } })
  })

  test("adds opencode's session cache key for openai-family providers", () => {
    const messages = [message("a"), message("b")]
    const key = (r: ReturnType<typeof ref>, cfg?: Record<string, unknown>) =>
      requestOptions(r, cfg, messages)?.promptCacheKey
    assert.match(key(ref({ npm: "@ai-sdk/openai" })), /^ses_[0-9a-f]{26}$/)
    assert.equal(key(ref({ npm: "@ai-sdk/openai", modelOptions: { setCacheKey: false } })), undefined)
    assert.equal(key(ref({ npm: "@ai-sdk/anthropic" })), undefined)
    assert.match(key(ref({ npm: "@ai-sdk/openai-compatible", modelOptions: { setCacheKey: true } })), /^ses_/)
  })

  test("sends the cache key of an openai-compatible model even without plugins", () => {
    const request = build(ref({ modelOptions: { setCacheKey: true } }))
    assert.match(String((request.http?.body as { prompt_cache_key?: string }).prompt_cache_key), /^ses_[0-9a-f]{26}$/)
  })
})
