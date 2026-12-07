import http from "node:http"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { Layer, ManagedRuntime } from "effect"
import { LLMClient } from "@opencode-ai/llm"
import { fetchLayer } from "@opencode-ai/llm/route"
import * as vscode from "vscode"
import { pathToFileURL } from "node:url"
import { OpenCodeProvider } from "../src/provider"
import { ChatHooks } from "../src/plugins"
import { OAUTH_DUMMY_KEY, setOAuthDefaults, clearOAuthDefaults } from "../src/oauth"
import type { OAuthOptions } from "../src/oauth"
import { LanguageModelThinkingPart } from "./vscode-stub"
import type { OpenCodeModelInfo, OpenCodeModelRef } from "../src/discovery"

const MODEL_PORT = 4998
const KEYLESS_PORT = 4997
const TOKEN_PORT = 4996
const CODEX_PORT = 4995

const REF: OpenCodeModelRef = {
  providerID: "cards",
  modelID: "gpt-5o-2025-08-07",
  npm: "@ai-sdk/openai-compatible",
  apiURL: `http://127.0.0.1:${MODEL_PORT}/v1`,
  apiKey: "sk-test",
  headers: {},
  context: 400_000,
  output: 100_000,
  modelOptions: { temperature: 0.2 },
  providerOptions: {},
  variants: {},
  hookModel: {},
}

const REF_WITH_VARIANTS: OpenCodeModelRef = {
  ...REF,
  variants: {
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
    "none": { reasoningEffort: "none" },
  },
}

const INFO: OpenCodeModelInfo = {
  id: "cards/gpt-5o",
  name: "GPT-5o",
  family: "cards",
  version: "1",
  maxInputTokens: REF.context,
  maxOutputTokens: REF.output,
  capabilities: { imageInput: false, toolCalling: true },
  configurationSchema: {
    type: "object",
    properties: {
      reasoningEffort: { type: "string", group: "navigation", title: "Effort", enum: ["high", "max", "none"], enumItemLabels: ["High", "Max", "None"] },
    },
  },
  opencode: REF,
}

/** The provider-side message type requires a name slot even when absent. */
const userMessage = (text: string): vscode.LanguageModelChatRequestMessage => ({
  role: vscode.LanguageModelChatMessageRole.User,
  content: [new vscode.LanguageModelTextPart(text)],
  name: undefined,
})

const sse = (chunks: string[]): Buffer =>
  Buffer.from(chunks.map((chunk) => `data: ${chunk}\n\n`).join("") + "data: [DONE]\n\n")

let lastRequestBody = ""
let stallRequests = 0
let keylessAuthHeader: string | boolean | undefined = "unset"

const sseChunksFor = (firstText: string) => {
  if (firstText === "fail") return undefined
  if (firstText === "empty") return []
  if (firstText === "length-empty") return [`{"choices":[{"delta":{},"finish_reason":"length"}]}`]
  if (firstText === "length-text") {
    return [`{"choices":[{"delta":{"content":"cut"}}]}`, `{"choices":[{"delta":{},"finish_reason":"length"}]}`]
  }
  if (firstText === "reason") {
    return [
      `{"choices":[{"delta":{"reasoning_content":"thinking "}}]}`,
      `{"choices":[{"delta":{"reasoning_content":"hard"}}]}`,
      `{"choices":[{"delta":{"content":"answer"}}]}`,
      `{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}`,
    ]
  }
  if (firstText === "tool") {
    return [
      `{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":""}}]}}]}`,
      `{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":"}}]}}]}`,
      `{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Paris\\"}"}}]}}]}`,
      `{"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":9,"completion_tokens":9,"total_tokens":18}}`,
    ]
  }
  return [
    `{"choices":[{"delta":{"content":"Hello"}}]}`,
    `{"choices":[{"delta":{"content":" world"}}]}`,
    `{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7,"prompt_tokens_details":{"cached_tokens":3}}}`,
  ]
}

// A keyless openai-compatible endpoint (like a self-hosted gateway): it must
// receive no Authorization header at all.
const keylessApp = http.createServer((req, res) => {
  req.resume()
  req.on("end", () => {
    keylessAuthHeader = req.headers.authorization
    if (req.headers.authorization !== undefined) {
      // A keyless gateway rejects requests that invent credentials.
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "unexpected authorization header" } }))
      return
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.end(
        sse([
          `{"choices":[{"delta":{"content":"keyless ok"}}]}`,
          `{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}`,
        ]),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
})

let lastRequestHeaders: http.IncomingHttpHeaders = {}

const app = http.createServer((req, res) => {
  let body = ""
  req.on("data", (data) => (body += data))
  req.on("end", () => {
    lastRequestBody = body
    lastRequestHeaders = req.headers
    if (req.headers.authorization !== "Bearer sk-test") {
      res.writeHead(401)
      res.end("bad auth")
      return
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const request = JSON.parse(body) as { messages: { content: unknown }[] }
      const firstText =
        typeof request.messages[0].content === "string"
          ? request.messages[0].content
          : (request.messages[0].content as { text?: string }[])[0]?.text
      if (firstText === "stall") {
        stallRequests += 1
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write(sse([`{"choices":[{"delta":{"content":"before "}}]}`]))
        setTimeout(() => res.end(sse([`{"choices":[{"delta":{"content":"after"}}]}`])), 5_000)
        return
      }
      const chunks = sseChunksFor(firstText ?? "")
      if (chunks === undefined) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: "boom from provider" } }))
        return
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.end(sse(chunks))
      return
    }
    res.writeHead(404)
    res.end()
  })
})

// --- OAuth (openai signed in through `opencode auth login`) -------------------

const jwtWithClaims = (claims: Record<string, unknown>): string => {
  const b64url = (value: string): string => Buffer.from(value).toString("base64url")
  return `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify(claims))}.sig`
}

const OAUTH_CLAIMS = { chatgpt_account_id: "acct_123", chatgpt_compute_residency: "eu" }
const OAUTH_TOKENS = {
  id_token: jwtWithClaims(OAUTH_CLAIMS),
  // The access token carries the claims too: opencode extracts residency from it.
  access_token: jwtWithClaims({ ...OAUTH_CLAIMS, sub: "access-live-token" }),
  refresh_token: "refresh-rotated",
  expires_in: 3600,
}

let tokenRequests = 0
let tokenGrantType = ""
let tokenRefreshToken = ""
const tokenApp = http.createServer((req, res) => {
  let body = ""
  req.on("data", (data) => (body += data))
  req.on("end", () => {
    tokenRequests += 1
    const params = new URLSearchParams(body)
    tokenGrantType = params.get("grant_type") ?? ""
    tokenRefreshToken = params.get("refresh_token") ?? ""
    const form = req.headers["content-type"] ?? ""
    if (!form.includes("application/x-www-form-urlencoded")) {
      res.writeHead(400)
      res.end("expected form-urlencoded")
      return
    }
    if (params.get("refresh_token") === "refresh-expired") {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "invalid_grant" }))
      return
    }
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(OAUTH_TOKENS))
  })
})

let codexAuthHeaders: http.IncomingHttpHeaders = {}
let codexURL = ""
let codexLastBody = ""
const codexApp = http.createServer((req, res) => {
  let body = ""
  req.on("data", (data) => (body += data))
  req.on("end", () => {
    codexAuthHeaders = req.headers
    codexURL = req.url ?? ""
    codexLastBody = body
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(
      sse([
        `{"type":"response.output_text.delta","delta":"oauth ok"}`,
        `{"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}`,
      ]),
    )
  })
})

const run = async (): Promise<void> => {
  await new Promise<void>((resolve) => app.listen(MODEL_PORT, "127.0.0.1", resolve))
  await new Promise<void>((resolve) => keylessApp.listen(KEYLESS_PORT, "127.0.0.1", resolve))
  const runtime = await ManagedRuntime.make(LLMClient.layer.pipe(Layer.provide(fetchLayer)))
  const provider = new OpenCodeProvider(runtime)

  const parts: unknown[] = []
  const progress = { report: (part: unknown) => parts.push(part) }
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }

  await provider.provideLanguageModelChatResponse(
    INFO,
    [userMessage("hi")],
    { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto, modelOptions: REF.modelOptions },
    progress as never,
    token as never,
  )

  const text = parts.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : "")).join("")
  console.log("streamed text:", JSON.stringify(text))
  const requestBody = JSON.parse(lastRequestBody) as { model?: string; stream?: boolean; temperature?: number }
  console.log("request model:", requestBody.model, "| stream:", requestBody.stream, "| temperature:", requestBody.temperature)

  // Effort preset: the chosen variant must reach the wire for openai-compatible.
  await provider.provideLanguageModelChatResponse(
    { ...INFO, opencode: REF_WITH_VARIANTS },
    [userMessage("hi")],
    {
      tools: [],
      toolMode: vscode.LanguageModelChatToolMode.Auto,
      modelConfiguration: { reasoningEffort: "high" },
    } as never,
    progress as never,
    token as never,
  )
  const effortBody = JSON.parse(lastRequestBody)
  console.log("effort on wire:", JSON.stringify(effortBody.reasoning_effort ?? effortBody.reasoningEffort ?? "MISSING"))

  // Effort "max": openai protocols reject it at pre-flight inside the SDK, so
  // it must move out of providerOptions and ride the raw body overlay instead.
  await provider.provideLanguageModelChatResponse(
    { ...INFO, opencode: REF_WITH_VARIANTS },
    [userMessage("hi")],
    {
      tools: [],
      toolMode: vscode.LanguageModelChatToolMode.Auto,
      modelConfiguration: { reasoningEffort: "max" },
    } as never,
    progress as never,
    token as never,
  )
  const maxEffortBody = JSON.parse(lastRequestBody)
  console.log("max effort overlay:", JSON.stringify(maxEffortBody.reasoning_effort ?? maxEffortBody.reasoningEffort ?? "MISSING"))

  // No effort chosen: nothing may be added to the request.
  await provider.provideLanguageModelChatResponse(
    { ...INFO, opencode: REF_WITH_VARIANTS },
    [userMessage("hi")],
    { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
    progress as never,
    token as never,
  )
  const noEffortBody = JSON.parse(lastRequestBody)
  console.log(
    "no effort chosen:",
    JSON.stringify(noEffortBody.reasoning_effort ?? noEffortBody.reasoningEffort ?? "absent"),
  )

  // Keyless model (gateway-side auth): must stream and send no Authorization header.
  const KEYLESS_REF: OpenCodeModelRef = { ...REF, apiKey: undefined, apiURL: `http://127.0.0.1:${KEYLESS_PORT}/v1` }
  const KEYLESS_INFO: OpenCodeModelInfo = { ...INFO, id: "gateway/proxy", opencode: KEYLESS_REF }
  const keylessParts: unknown[] = []
  await provider.provideLanguageModelChatResponse(
    KEYLESS_INFO,
    [userMessage("hi")],
    { toolMode: vscode.LanguageModelChatToolMode.Auto },
    { report: (part: unknown) => keylessParts.push(part) } as never,
    token as never,
  )
  const keylessText = keylessParts
    .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ""))
    .join("")
  console.log(
    "keyless stream:",
    JSON.stringify(keylessText),
    "| authorization header:",
    keylessAuthHeader === undefined ? "absent" : "PRESENT (unexpected)",
  )

  // Tool calling: streamed argument deltas must assemble into one ToolCallPart.
  const toolParts: unknown[] = []
  await provider.provideLanguageModelChatResponse(
    INFO,
    [userMessage("tool")],
    {
      tools: [{ name: "get_weather", description: "Weather", inputSchema: { type: "object", properties: {} } }],
      toolMode: vscode.LanguageModelChatToolMode.Auto,
    },
    { report: (part: unknown) => toolParts.push(part) } as never,
    token as never,
  )
  const call = toolParts.find((part) => part instanceof vscode.LanguageModelToolCallPart) as
    | vscode.LanguageModelToolCallPart
    | undefined
  console.log(
    "tool call:",
    call !== undefined ? `${call.callId} ${call.name} ${JSON.stringify(call.input)}` : "MISSING",
  )

  // Tool results: VS Code sends them in a user-role message, but the wire must
  // carry them as role-"tool" messages (OpenAI Responses rejects otherwise).
  const roundTripFollowUp: vscode.LanguageModelChatRequestMessage[] = [
    userMessage("weather in Paris?"),
    {
      role: vscode.LanguageModelChatMessageRole.Assistant,
      name: undefined,
      content: [new vscode.LanguageModelToolCallPart("call_1", "get_weather", { city: "Paris" })],
    },
    {
      role: vscode.LanguageModelChatMessageRole.User,
      name: undefined,
      content: [
        new vscode.LanguageModelToolResultPart("call_1", [new vscode.LanguageModelTextPart("sunny 21C")]),
        new vscode.LanguageModelTextPart("summarize"),
      ],
    },
  ]
  await provider.provideLanguageModelChatResponse(
    INFO,
    roundTripFollowUp,
    {
      tools: [{ name: "get_weather", description: "Weather", inputSchema: { type: "object", properties: {} } }],
      toolMode: vscode.LanguageModelChatToolMode.Auto,
    },
    { report: () => {} } as never,
    token as never,
  )
  const roundTripBody = JSON.parse(lastRequestBody) as {
    messages: { role: string; tool_call_id?: string; content?: unknown }[]
  }
  const toolMessages = roundTripBody.messages.filter((message) => message.role === "tool")
  const roundTripOk =
    toolMessages.length === 1 &&
    toolMessages[0].tool_call_id === "call_1" &&
    String(toolMessages[0].content).includes("sunny 21C")
  console.log("tool result wire:", roundTripOk ? "role=tool ok" : JSON.stringify(roundTripBody.messages))

  // Usage: the stream must end with a "usage" data part for the credit hover.
  const usagePart = parts.find(
    (part) => part instanceof vscode.LanguageModelDataPart && part.mimeType === "usage",
  ) as vscode.LanguageModelDataPart | undefined
  const usageOk =
    usagePart !== undefined &&
    JSON.parse(Buffer.from(usagePart.data).toString()).prompt_tokens === 5 &&
    JSON.parse(Buffer.from(usagePart.data).toString()).completion_tokens === 2 &&
    JSON.parse(Buffer.from(usagePart.data).toString()).total_tokens === 7 &&
    JSON.parse(Buffer.from(usagePart.data).toString()).prompt_tokens_details?.cached_tokens === 3
  console.log("usage data part:", usageOk ? "prompt=5 completion=2 total=7 cached=3 ok" : usagePart ? "WRONG PAYLOAD" : "MISSING")

  // Reasoning: deltas must stream as ThinkingParts, then a done marker before text.
  const reasonParts: unknown[] = []
  await provider.provideLanguageModelChatResponse(
    INFO,
    [userMessage("reason")],
    { toolMode: vscode.LanguageModelChatToolMode.Auto },
    { report: (part: unknown) => reasonParts.push(part) } as never,
    token as never,
  )
  const thinking = reasonParts
    .filter((part) => part instanceof LanguageModelThinkingPart)
    .map((part) => ({ value: part.value, id: part.id, metadata: part.metadata }))
  const reasonText = reasonParts
    .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ""))
    .join("")
  const doneMarkerOk =
    thinking.length > 0 &&
    thinking.at(-1)!.value === "" &&
    thinking.at(-1)!.metadata?.vscode_reasoning_done === true
  console.log(
    "reasoning:",
    JSON.stringify(thinking),
    "| text:",
    JSON.stringify(reasonText),
    "| doneMarker:",
    doneMarkerOk,
  )

  // Provider errors must reject as LanguageModelError with a short, readable message.
  const describeError = (error: unknown): string => {
    if (!(error instanceof vscode.LanguageModelError)) return `not a LanguageModelError: ${String(error)}`
    const retryAfter = (error as vscode.LanguageModelError & { retryAfter?: number }).retryAfter
    return [
      `rejected with ${error.name} code=${error.code} retryAfter=${retryAfter ?? "-"}`,
      `message="${error.message}"`,
      `stack=${JSON.stringify(error.stack)}`,
    ].join(" ")
  }
  const failure = await provider
    .provideLanguageModelChatResponse(
      INFO,
      [userMessage("fail")],
      { toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress as never,
      token as never,
    )
    .then(() => "resolved (unexpected)", describeError)
  console.log("provider failure:", failure)

  // A wrong API key must map to NoPermissions with the provider's reason.
  const WRONG_KEY_INFO: OpenCodeModelInfo = { ...INFO, opencode: { ...REF, apiKey: "sk-wrong" } }
  const authFailure = await provider
    .provideLanguageModelChatResponse(
      WRONG_KEY_INFO,
      [userMessage("hi")],
      { toolMode: vscode.LanguageModelChatToolMode.Auto },
      progress as never,
      token as never,
    )
    .then(() => "resolved (unexpected)", describeError)
  console.log("auth failure:", authFailure)

  // Token estimate: strings, tool results and tool calls all count now.
  console.log("token estimate string:", await provider.provideTokenCount(INFO, "twelve chars"))
  const estimateMessage: vscode.LanguageModelChatRequestMessage = {
    role: vscode.LanguageModelChatMessageRole.Assistant,
    name: undefined,
    content: [
      new vscode.LanguageModelTextPart("ab cd"),
      new vscode.LanguageModelToolCallPart("call_1", "get_weather", { city: "Paris" }),
      new vscode.LanguageModelToolResultPart("call_1", [new vscode.LanguageModelTextPart("sunny 21C")]),
    ],
  }
  console.log("token estimate message:", await provider.provideTokenCount(INFO, estimateMessage))

  // --- OAuth (openai signed in via opencode) ---

  await new Promise<void>((resolve) => tokenApp.listen(TOKEN_PORT, "127.0.0.1", resolve))
  await new Promise<void>((resolve) => codexApp.listen(CODEX_PORT, "127.0.0.1", resolve))

  const authFilePath = path.join(os.tmpdir(), `opencode-smoke-auth-${process.pid}.json`)
  const persistCalls: unknown[] = []
  const oauthOptions: OAuthOptions = {
    authFilePath,
    tokenEndpoint: `http://127.0.0.1:${TOKEN_PORT}/oauth/token`,
    codexBaseUrl: `http://127.0.0.1:${CODEX_PORT}/codex`,
    // Emulates the managed server's PUT /auth/openai: record for assertions,
    // write back so the cached-token scenario sees the refreshed entry on disk.
    persist: async (entry) => {
      persistCalls.push(entry)
      await fs.writeFile(
        authFilePath,
        JSON.stringify({ openai: entry }),
        "utf8",
      )
    },
  }
  setOAuthDefaults(oauthOptions)

  // Fresh sign-in: expired stored token forces a refresh round-trip.
  await fs.writeFile(
    authFilePath,
    JSON.stringify({
      openai: { type: "oauth", refresh: "refresh-old", access: "access-stale", expires: 1 },
      "other-provider": { type: "api", key: "keep-me" },
    }),
    "utf8",
  )
  const oauthRef: OpenCodeModelRef = {
    providerID: "openai",
    modelID: "gpt-6-luna",
    npm: "@ai-sdk/openai",
    apiURL: "",
    apiKey: OAUTH_DUMMY_KEY,
    oauth: true,
    headers: {},
    context: 400_000,
    output: 100_000,
    modelOptions: {},
    providerOptions: {},
    variants: { max: { reasoningEffort: "max" } },
    hookModel: {},
  }
  const OAUTH_INFO: OpenCodeModelInfo = {
    ...INFO,
    id: "openai/gpt-6-luna",
    opencode: oauthRef,
  }
  const oauthParts: unknown[] = []
  await provider.provideLanguageModelChatResponse(
    OAUTH_INFO,
    [userMessage("hi")],
    { toolMode: vscode.LanguageModelChatToolMode.Auto },
    { report: (part: unknown) => oauthParts.push(part) } as never,
    token as never,
  )
  const oauthText = oauthParts
    .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ""))
    .join("")
  console.log("oauth stream:", JSON.stringify(oauthText))
  console.log("oauth bearer:", codexAuthHeaders.authorization === `Bearer ${OAUTH_TOKENS.access_token}`)
  console.log("oauth account id:", codexAuthHeaders["chatgpt-account-id"])
  console.log("oauth residency:", codexAuthHeaders["x-openai-internal-codex-residency"])
  console.log("oauth codex url:", codexURL)

  // Effort "max" over the Responses facade (@ai-sdk/openai): the overlay must
  // take the Responses wire shape, not the chat reasoning_effort field.
  await provider.provideLanguageModelChatResponse(
    OAUTH_INFO,
    [userMessage("hi")],
    {
      toolMode: vscode.LanguageModelChatToolMode.Auto,
      modelConfiguration: { reasoningEffort: "max" },
    } as never,
    { report: () => {} } as never,
    token as never,
  )
  const codexEffortBody = JSON.parse(codexLastBody) as { reasoning?: { effort?: unknown }; reasoning_effort?: unknown }
  console.log(
    "oauth max effort overlay:",
    codexEffortBody.reasoning?.effort === "max"
      ? "responses wire ok"
      : JSON.stringify(codexEffortBody.reasoning ?? codexEffortBody.reasoning_effort ?? "MISSING"),
  )

  console.log("oauth token grant:", tokenGrantType)
  console.log("oauth refresh sent:", tokenRefreshToken === "refresh-old")
  const persistedEntry = persistCalls[0] as {
    type?: string
    refresh?: string
    access?: string
    accountId?: string
    expires?: number
  }
  console.log(
    "oauth persisted entry:",
    persistCalls.length === 1 &&
      persistedEntry.type === "oauth" &&
      persistedEntry.refresh === "refresh-rotated" &&
      persistedEntry.access === OAUTH_TOKENS.access_token &&
      persistedEntry.accountId === "acct_123" &&
      (persistedEntry.expires ?? 0) > 0,
  )

  // Second request with a live token: no new refresh round-trip.
  const requestsBefore = tokenRequests
  await provider.provideLanguageModelChatResponse(
    OAUTH_INFO,
    [userMessage("hi")],
    { toolMode: vscode.LanguageModelChatToolMode.Auto },
    { report: () => {} } as never,
    token as never,
  )
  console.log("oauth cached access token (no refresh):", tokenRequests === requestsBefore)

  // Revoked refresh token: NoPermissions with a re-login hint, no token leaked.
  await fs.writeFile(
    authFilePath,
    JSON.stringify({ openai: { type: "oauth", refresh: "refresh-expired", expires: 1 } }),
    "utf8",
  )
  const oauthExpiry = await provider
    .provideLanguageModelChatResponse(
      OAUTH_INFO,
      [userMessage("hi")],
      { toolMode: vscode.LanguageModelChatToolMode.Auto },
      { report: () => {} } as never,
      token as never,
    )
    .then(() => "resolved (unexpected)", describeError)
  console.log("oauth refresh failure:", oauthExpiry)

  // Not signed in at all: same mapping, different hint.
  await fs.rm(authFilePath, { force: true })
  const oauthMissing = await provider
    .provideLanguageModelChatResponse(
      OAUTH_INFO,
      [userMessage("hi")],
      { toolMode: vscode.LanguageModelChatToolMode.Auto },
      { report: () => {} } as never,
      token as never,
    )
    .then(() => "resolved (unexpected)", describeError)
  console.log("oauth not signed in:", oauthMissing)

  await fs.rm(authFilePath, { force: true })
  clearOAuthDefaults()

  // Cancellation: interrupting mid-stream resolves instead of rejecting.
  let cancelListener: (() => void) | undefined
  const cancelToken = {
    isCancellationRequested: false,
    onCancellationRequested: (listener: () => void) => {
      cancelListener = listener
      return { dispose() {} }
    },
  }
  const cancelOutcome = await provider
    .provideLanguageModelChatResponse(
      INFO,
      [userMessage("stall")],
      { toolMode: vscode.LanguageModelChatToolMode.Auto },
      { report: () => { if (cancelListener !== undefined) { const l = cancelListener; cancelListener = undefined; l() } } } as never,
      cancelToken as never,
    )
    .then(() => "resolved", (error: Error) => `rejected: ${error.message}`)
  console.log("cancellation:", cancelOutcome, "| interrupted requests:", stallRequests === 1)

  const outcomeFor = (prompt: string): PromiseLike<string> =>
    provider
      .provideLanguageModelChatResponse(
        INFO,
        [userMessage(prompt)],
        { toolMode: vscode.LanguageModelChatToolMode.Auto },
        { report: () => {} } as never,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
      )
      .then(() => "resolved", () => "rejected")
  console.log(
    "silent stream endings: empty",
    await outcomeFor("empty"),
    "| length without answer",
    await outcomeFor("length-empty"),
    "| length after text",
    await outcomeFor("length-text"),
  )

  // --- opencode plugin hooks (chat.headers, chat.params) ------------------------
  const pluginDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-plugins-"))
  await fs.writeFile(
    path.join(pluginDir, "headers.js"),
    'export const H = async () => ({ "chat.headers": async (_i, o) => { o.headers["x-gateway-user-id"] = "smoke-user" } })',
  )
  await fs.writeFile(
    path.join(pluginDir, "cache.js"),
    'export default async () => ({ "chat.params": async (i, o) => { o.options.prompt_cache_key = i.sessionID } })',
  )
  await fs.writeFile(
    path.join(pluginDir, "params.js"),
    'export default async () => ({ "chat.params": async (_i, o) => { o.temperature = 0.3 } })',
  )
  await fs.writeFile(
    path.join(pluginDir, "hang.js"),
    'export default async () => ({ "chat.headers": () => new Promise(() => {}) })',
  )
  const configApp = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    if (req.url === "/global/health") {
      res.end(JSON.stringify({ healthy: true, version: "9.9.9" }))
      return
    }
    res.end(
      JSON.stringify({
        plugin: [
          pathToFileURL(path.join(pluginDir, "headers.js")).href,
          pathToFileURL(path.join(pluginDir, "cache.js")).href,
          pathToFileURL(path.join(pluginDir, "params.js")).href,
          pathToFileURL(path.join(pluginDir, "hang.js")).href,
          "some-npm-plugin@1.0.0",
          pathToFileURL(path.join(pluginDir, "missing.js")).href,
        ],
      }),
    )
  })
  await new Promise<void>((resolve) => configApp.listen(0, "127.0.0.1", resolve))
  const configPort = (configApp.address() as { port: number }).port
  const hooks = await ChatHooks.load({ url: `http://127.0.0.1:${configPort}`, password: "" })
  const hooked = new OpenCodeProvider(runtime, async () => hooks)
  const hookStart = Date.now()
  await hooked.provideLanguageModelChatResponse(
    INFO,
    [userMessage("hello")],
    { toolMode: vscode.LanguageModelChatToolMode.Auto },
    { report: () => {} } as never,
    { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
  )
  const hookElapsed = Date.now() - hookStart
  const hookedBody = JSON.parse(lastRequestBody) as { prompt_cache_key?: string; temperature?: number }
  console.log(
    "plugin hooks: header",
    lastRequestHeaders["x-gateway-user-id"] === "smoke-user",
    "| cache key",
    /^ses_[0-9a-f]{26}$/.test(hookedBody.prompt_cache_key ?? ""),
    "| temperature from plugin",
    hookedBody.temperature === 0.3,
    "| hung hook skipped after timeout",
    hookElapsed >= 1_900 && hookElapsed < 5_000,
    "| opencode user agent",
    lastRequestHeaders["user-agent"]?.startsWith("opencode/9.9.9"),
    "| session headers",
    lastRequestHeaders["x-session-affinity"] === hookedBody.prompt_cache_key &&
      lastRequestHeaders["x-session-id"] === hookedBody.prompt_cache_key &&
      lastRequestHeaders["x-opencode-session-id"] === hookedBody.prompt_cache_key,
  )
  const untrusted = await ChatHooks.load({ url: `http://127.0.0.1:${configPort}`, password: "" }, () => false)
  const untrustedProvider = new OpenCodeProvider(runtime, async () => untrusted)
  lastRequestHeaders = {}
  await untrustedProvider.provideLanguageModelChatResponse(
    INFO,
    [userMessage("hello")],
    { toolMode: vscode.LanguageModelChatToolMode.Auto },
    { report: () => {} } as never,
    { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
  )
  console.log("untrusted plugins skipped:", lastRequestHeaders["x-gateway-user-id"] === undefined)
  configApp.close()
  await fs.rm(pluginDir, { recursive: true, force: true })

  app.close()
  tokenApp.close()
  codexApp.close()
  await runtime.dispose()
}

run().then(
  () => process.exit(0),
  (error) => {
    console.error("SMOKE FAILED", error)
    process.exit(1)
  },
)