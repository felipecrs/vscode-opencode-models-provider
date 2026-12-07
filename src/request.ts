import * as vscode from "vscode"
import {
  LLM,
  ToolCallPart,
  ToolDefinition,
  ToolResultPart,
  type JsonSchema,
  type LLMRequest,
  type Model,
} from "@opencode-ai/llm"
import * as Anthropic from "@opencode-ai/llm/providers/anthropic"
import * as Azure from "@opencode-ai/llm/providers/azure"
import * as Google from "@opencode-ai/llm/providers/google"
import * as OpenAI from "@opencode-ai/llm/providers/openai"
import * as OpenAICompatible from "@opencode-ai/llm/providers/openai-compatible"
import * as OpenRouter from "@opencode-ai/llm/providers/openrouter"
import * as XAI from "@opencode-ai/llm/providers/xai"
import { Auth } from "@opencode-ai/llm/route"
import type { OpenCodeModelInfo, OpenCodeModelRef } from "./discovery"
import type { OAuthOverrides } from "./oauth"
import { createHash } from "node:crypto"
import type { HookExtras } from "./plugins"

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// --- messages -----------------------------------------------------------------

const partText = (part: unknown): string => {
  if (part instanceof vscode.LanguageModelTextPart) return part.value
  try {
    return JSON.stringify(part) ?? ""
  } catch {
    return String(part)
  }
}

function contentParts(
  parts: ReadonlyArray<vscode.LanguageModelInputPart | unknown>,
  toolNames: ReadonlyMap<string, string>,
): any[] {
  const converted: any[] = []
  for (const part of parts) {
    if (part instanceof vscode.LanguageModelTextPart) {
      converted.push({ type: "text", text: part.value })
    } else if (part instanceof vscode.LanguageModelDataPart) {
      converted.push({ type: "media", mediaType: part.mimeType, data: part.data })
    } else if (part instanceof vscode.LanguageModelToolCallPart) {
      converted.push(
        ToolCallPart.make({
          id: part.callId,
          name: part.name,
          input: isRecord(part.input) ? part.input : {},
        }),
      )
    } else if (part instanceof vscode.LanguageModelToolResultPart) {
      converted.push(
        ToolResultPart.make({
          id: part.callId,
          name: toolNames.get(part.callId) ?? part.callId,
          result: part.content.map(partText).join(""),
          resultType: "text",
        }),
      )
    }
    // LanguageModelPromptTsxPart and unknown future parts are skipped.
  }
  return converted
}

// --- tools, generation ----------------------------------------------------------

const jsonSchema = (value: unknown): JsonSchema => {
  if (!isRecord(value)) return { type: "object", properties: {} }
  if (isRecord(value.jsonSchema)) return value.jsonSchema
  return value
}

const tools = (input: readonly vscode.LanguageModelChatTool[] | undefined) =>
  (input ?? []).map((tool) =>
    ToolDefinition.make({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: jsonSchema(tool.inputSchema),
    }),
  )

/**
 * VS Code gives providers no chat id. The first message alone is usually the
 * shared instructions prompt, so the first two identify a conversation.
 */
export function sessionIdFor(messages: readonly vscode.LanguageModelChatRequestMessage[]): string {
  const text = (message: vscode.LanguageModelChatRequestMessage): string =>
    message.content.map((part: unknown) => (isRecord(part) && "value" in part ? String(part.value) : "")).join("")
  const digest = createHash("sha256").update(messages.slice(0, 2).map(text).join("\n")).digest("hex")
  return `ses_${digest.slice(0, 26)}`
}

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const generation = (modelOptions: { readonly [name: string]: any } | undefined) => {
  const options = modelOptions ?? {}
  const result = {
    maxTokens: finite(options.maxOutputTokens),
    temperature: finite(options.temperature),
    topP: finite(options.topP),
    topK: finite(options.topK),
  }
  return Object.values(result).some((value) => value !== undefined) ? result : undefined
}

// --- provider routing ------------------------------------------------------------

const nonEmpty = <T extends object>(value: T): T | undefined => (Object.keys(value).length > 0 ? value : undefined)

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined

const asStringRecord = (value: unknown): Record<string, string> | undefined => {
  if (!isRecord(value)) return undefined
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

/**
 * Build the routed `Model` for one opencode model with the same facade calls
 * opencode's native runtime makes. Throws when a facade requires a base URL
 * the opencode config does not provide. Pre-resolved OAuth credentials (see
 * provider.ts) win over the placeholder key from the discovery payload.
 */
function dispatch(ref: OpenCodeModelRef, oauth?: OAuthOverrides, hookHeaders?: Record<string, string>): Model {
  // Keyless models must send no Authorization header, but `apiKey: undefined`
  // fails the auth layer pre-flight. Route through `Auth.none` (a header
  // passthrough), like opencode's runtime which only sets a key when the
  // provider defines one.
  const parameters = (baseURL?: string) => ({
    ...(oauth !== undefined
      ? { auth: Auth.bearer(oauth.apiKey) }
      : ref.apiKey === undefined
        ? { auth: Auth.none }
        : { apiKey: ref.apiKey }),
    baseURL: oauth?.baseURL ?? (baseURL || undefined),
    headers: nonEmpty({ ...ref.headers, ...hookHeaders, ...oauth?.headers }),
    limits: { context: ref.context, output: ref.output },
  })
  switch (ref.npm) {
    case "@ai-sdk/openai":
      return OpenAI.configure({ ...parameters(ref.apiURL), queryParams: asStringRecord(ref.providerOptions.queryParams) }).model(ref.modelID)
    case "@ai-sdk/xai":
      return XAI.configure(parameters(ref.apiURL)).model(ref.modelID)
    case "@ai-sdk/azure": {
      const resourceName = asString(ref.providerOptions.resourceName)
      if (ref.apiURL === "" && resourceName === undefined) {
        throw new Error(`azure model ${ref.providerID}/${ref.modelID} needs a base URL or resourceName`)
      }
      // AtLeastOne<baseURL|resourceName> cannot be proven by the type system
      // after the runtime guard above, so one bridging cast is needed.
      return Azure.configure({
        ...parameters(ref.apiURL),
        resourceName,
        apiVersion: asString(ref.providerOptions.apiVersion),
        useCompletionUrls: asBoolean(ref.providerOptions.useCompletionUrls),
        queryParams: asStringRecord(ref.providerOptions.queryParams),
      } as Azure.Config).model(ref.modelID)
    }
    case "@ai-sdk/anthropic":
      return Anthropic.configure(parameters(ref.apiURL)).model(ref.modelID)
    case "@ai-sdk/google":
      return Google.configure(parameters(ref.apiURL)).model(ref.modelID)
    case "@openrouter/ai-sdk-provider":
      return OpenRouter.configure(parameters(ref.apiURL)).model(ref.modelID)
    case "@ai-sdk/openai-compatible": {
      const baseURL = ref.apiURL
      if (baseURL === "") {
        throw new Error(`provider ${ref.providerID} (${ref.modelID}) does not expose a base URL`)
      }
      // baseURL is a required literal here, not the optional string the
      // shared parameter helper produces.
      return OpenAICompatible.configure({ ...parameters(baseURL), baseURL, provider: ref.providerID }).model(
        ref.modelID,
      )
    }
    default:
      throw new Error(`provider package ${ref.npm} is not supported`)
  }
}

/** Deep-merges `patch` into `base` (new objects, never mutates inputs). */
const deepMerge = (base: Record<string, any>, patch: Record<string, any>): Record<string, any> => {
  const result: Record<string, any> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    result[key] = isRecord(result[key]) && isRecord(value) ? deepMerge(result[key], value) : value
  }
  return result
}

// opencode's ProviderTransform.options: these providers cache by a key derived
// from the session unless the model sets `setCacheKey: false`; any other
// provider opts in with `setCacheKey: true`.
const SESSION_CACHE_KEY_NPMS = new Set(["@ai-sdk/openai", "@ai-sdk/azure", "@ai-sdk/xai"])

/** Model options for a request: effort variant merged in, plus opencode's session cache key. */
export function requestOptions(
  ref: OpenCodeModelRef,
  configuration: Record<string, unknown> | undefined,
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): Record<string, any> | undefined {
  const merged = mergedModelOptions(ref, configuration)
  if (merged?.setCacheKey === false) return merged
  if (!SESSION_CACHE_KEY_NPMS.has(ref.npm) && merged?.setCacheKey !== true) return merged
  return { ...merged, promptCacheKey: sessionIdFor(messages) }
}

/** Model options with the selected effort variant merged over the config ones. */
export function mergedModelOptions(
  ref: OpenCodeModelRef,
  configuration: Record<string, unknown> | undefined,
): Record<string, any> | undefined {
  const base = isRecord(ref.modelOptions) ? ref.modelOptions : {}
  // The effort preset payload (e.g. {reasoningEffort: "max"}) merges over the
  // per-model options from the opencode config, exactly like opencode merges
  // the selected variant into its provider options before a request.
  const effort = configuration?.reasoningEffort
  const options =
    typeof effort === "string" && isRecord(ref.variants[effort])
      ? deepMerge(base, ref.variants[effort])
      : base
  return Object.keys(options).length > 0 ? options : undefined
}

// Efforts accepted by the OpenAI Chat and Responses protocols; their allowlist
// is `ReasoningEfforts` without "max" (OpenAIOptions.isReasoningEffort).
const OPENAI_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"])
const REASONING_EFFORTS = new Set([...OPENAI_REASONING_EFFORTS, "max"])

const isChatFamily = (ref: OpenCodeModelRef): boolean =>
  ref.npm === "@ai-sdk/openai-compatible" ||
  ref.npm === "@openrouter/ai-sdk-provider" ||
  (ref.npm === "@ai-sdk/azure" && asBoolean(ref.providerOptions.useCompletionUrls) === true)

/**
 * Raw body overlay for reasoning efforts those protocols reject at pre-flight
 * ("max" is the only one today) yet the upstream APIs accept on the wire. The
 * `http.body` overlay is the passthrough opencode itself uses for such fields:
 * it is deep-merged over the protocol body and not part of the protocol-owned
 * denylist. Wire shape follows the route each facade serves by default, the
 * same mapping opencode's gateway provider-options lowerers produce.
 */
function effortBodyOverlay(
  ref: OpenCodeModelRef,
  modelOptions: Record<string, any> | undefined,
): Record<string, unknown> | undefined {
  const effort = modelOptions?.reasoningEffort
  if (typeof effort !== "string" || !REASONING_EFFORTS.has(effort) || OPENAI_REASONING_EFFORTS.has(effort)) {
    return undefined
  }
  const chatFamily = isChatFamily(ref)
  switch (ref.npm) {
    case "@ai-sdk/openai":
    case "@ai-sdk/xai":
    case "@ai-sdk/azure":
    case "@openrouter/ai-sdk-provider":
    case "@ai-sdk/openai-compatible":
      return chatFamily ? { reasoning_effort: effort } : { reasoning: { effort } }
    default:
      return undefined
  }
}

/** Namespaces the model request options for the LLM package protocol of `ref`. */
function providerOptionsFor(
  ref: OpenCodeModelRef,
  modelOptions: Record<string, any> | undefined,
  bodyOverlay: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  if (modelOptions === undefined) return undefined
  // The overlaid effort rides the raw request body instead of the SDK options,
  // whose OpenAI protocol gates would reject it before the request is sent.
  const options = { ...modelOptions }
  if (bodyOverlay !== undefined) delete options.reasoningEffort
  if (Object.keys(options).length === 0) return undefined
  switch (ref.npm) {
    case "@ai-sdk/anthropic":
      return { anthropic: options }
    case "@ai-sdk/google":
      return { gemini: options }
    case "@openrouter/ai-sdk-provider":
      return { openai: options, openrouter: options }
    case "@ai-sdk/azure":
      return { openai: options, azure: options }
    default:
      return { openai: options }
  }
}

/** Converts a VS Code chat request into an `@opencode-ai/llm` request. */
export function buildRequest(
  model: OpenCodeModelInfo,
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  options: vscode.ProvideLanguageModelChatResponseOptions,
  oauth?: OAuthOverrides,
  extras?: HookExtras,
): LLMRequest {
  const toolNames = new Map<string, string>()
  // VS Code delivers tool results as parts of a user-role message, but every
  // LLM protocol expects them as standalone role-"tool" messages; keeping them
  // in the user message makes e.g. OpenAI Responses reject the request.
  const converted: LLM.MessageInput[] = []
  for (const message of messages) {
    if (message.role !== vscode.LanguageModelChatMessageRole.Assistant) {
      const results = message.content.filter(
        (part): part is vscode.LanguageModelToolResultPart =>
          part instanceof vscode.LanguageModelToolResultPart,
      )
      if (results.length === 0) {
        converted.push({ role: "user", content: contentParts(message.content, toolNames) })
        continue
      }
      const rest = contentParts(
        message.content.filter((part) => !(part instanceof vscode.LanguageModelToolResultPart)),
        toolNames,
      )
      if (rest.length > 0) converted.push({ role: "user", content: rest })
      for (const part of results) {
        converted.push({ role: "tool", content: contentParts([part], toolNames) })
      }
    } else {
      converted.push({ role: "assistant", content: contentParts(message.content, toolNames) })
    }
  }
  const toolList = tools(options.tools)
  const toolChoice =
    toolList.length === 0
      ? undefined
      : options.toolMode === vscode.LanguageModelChatToolMode.Required
        ? "required"
        : "auto"
  const hooked = extras?.options ?? requestOptions(model.opencode, options.modelConfiguration, messages)
  let modelOptions = hooked !== undefined && Object.keys(hooked).length > 0 ? hooked : undefined
  // The chat-completions protocol has no prompt cache key option: the key a
  // plugin sets rides the raw body, as the AI SDK's openai-compatible does.
  const cacheKey = modelOptions?.prompt_cache_key ?? modelOptions?.promptCacheKey
  let cacheKeyOverlay: Record<string, unknown> | undefined
  if (typeof cacheKey === "string" && isChatFamily(model.opencode)) {
    const { prompt_cache_key: _snake, promptCacheKey: _camel, ...rest } = modelOptions!
    modelOptions = Object.keys(rest).length > 0 ? rest : undefined
    cacheKeyOverlay = { prompt_cache_key: cacheKey }
  }
  const effortOverlay = effortBodyOverlay(model.opencode, modelOptions)
  const bodyOverlay = effortOverlay || cacheKeyOverlay ? { ...effortOverlay, ...cacheKeyOverlay } : undefined
  return LLM.request({
    model: dispatch(model.opencode, oauth, extras?.headers),
    messages: converted,
    tools: toolList,
    toolChoice,
    generation: generation(extras?.generation ?? options.modelOptions),
    providerOptions: providerOptionsFor(model.opencode, modelOptions, effortOverlay),
    ...(bodyOverlay !== undefined ? { http: { body: bodyOverlay } } : {}),
  })
}