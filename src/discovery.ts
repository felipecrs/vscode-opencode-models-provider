import * as vscode from "vscode"
import { OAUTH_DUMMY_KEY } from "./oauth"

// Extension: no API proposal declares `configurationSchema` (used on the
// model information for the local reasoning-effort picker) or the request
// `modelConfiguration` counterpart, but the runtime handles both since 1.144.
declare module "vscode" {
  interface LanguageModelChatInformation {
    configurationSchema?: Record<string, unknown>
  }
  interface ProvideLanguageModelChatResponseOptions {
    modelConfiguration?: Record<string, unknown>
  }
}

/**
 * opencode provider packages this extension can dispatch with the
 * `@opencode-ai/llm` provider facades. Models using any other package are
 * skipped during discovery.
 */
export const supportedNpm = [
  "@ai-sdk/anthropic",
  "@ai-sdk/azure",
  "@ai-sdk/google",
  "@ai-sdk/openai",
  "@ai-sdk/openai-compatible",
  "@ai-sdk/xai",
  "@openrouter/ai-sdk-provider",
] as const

export type SupportedNpm = (typeof supportedNpm)[number]

/** Everything needed to route a request to one opencode model. */
export interface OpenCodeModelRef {
  readonly providerID: string
  /** Model id to send on the wire (opencode's `api.id`). */
  readonly modelID: string
  readonly npm: SupportedNpm
  /** Base URL opencode would use for this model ("" when unset). */
  readonly apiURL: string
  readonly apiKey?: string
  /** Provider and model headers merged, model entries win. */
  readonly headers: Record<string, string>
  readonly context: number
  readonly output: number
  /** Per-model request options from the opencode config. */
  readonly modelOptions: Record<string, any>
  /** Provider-level options (resourceName, apiVersion, queryParams, ...). */
  readonly providerOptions: Record<string, any>
  /** True when opencode authenticates this provider via OAuth (dummy key). */
  readonly oauth?: boolean
  /**
   * Effort presets resolved by the opencode server (`model.variants`):
   * key = preset name, value = option overrides to merge into a request.
   */
  readonly variants: Readonly<Record<string, Readonly<Record<string, any>>>>
  /** The server's model record, handed to opencode plugin hooks as `input.model`. */
  readonly hookModel: Record<string, any>
}

/** A model entry as surfaced to VS Code, carrying its opencode dispatch data. */
export interface OpenCodeModelInfo extends vscode.LanguageModelChatInformation {
  readonly opencode: OpenCodeModelRef
}

export interface ServerConfig {
  /** Base URL reported by the managed server's startup banner. */
  readonly url: string
  /** Generated per-session Basic auth password; username is always "opencode". */
  readonly password: string
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const stringRecord = (value: unknown): Record<string, string> => {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined

/**
 * Resolves a base URL the way opencode's own runtime does: provider
 * options win over the model catalogue URL, then `${ENV}` placeholders are
 * substituted from the environment (unmatched placeholders stay in place).
 */
const resolvedBaseURL = (providerOptions: Record<string, any>, apiURL: unknown): string => {
  const raw =
    typeof providerOptions.baseURL === "string" && providerOptions.baseURL !== ""
      ? providerOptions.baseURL
      : typeof apiURL === "string"
        ? apiURL
        : ""
  return raw.replace(/\$\{([^}]+)\}/g, (item, key: string) => process.env[key] ?? item)
}

/**
 * Validated `model.variants` entries, in server order (which is opencode
 * weakest-to-strongest and matches its own TUI cycle order).
 */
const variantsOf = (value: unknown): Record<string, Record<string, any>> => {
  const result: Record<string, Record<string, any>> = {}
  if (!isRecord(value)) return result
  for (const [key, options] of Object.entries(value)) {
    if (key !== "" && isRecord(options)) result[key] = options
  }
  return result
}

/** VS Code-style display label for an effort preset key. */
const effortLabel = (key: string): string => {
  const special: Record<string, string> = { xhigh: "Extra High" }
  return special[key] ?? (key === "" ? "" : key[0]!.toUpperCase() + key.slice(1))
}

/** `configurationSchema` making an effort preset selectable in VS Code pickers. */
const configurationSchemaFor = (
  variants: Readonly<Record<string, Readonly<Record<string, any>>>>,
): Record<string, unknown> | undefined => {
  const keys = Object.keys(variants)
  if (keys.length === 0) return undefined
  // No `default`: unset means "let the provider decide", matching what the
  // opencode CLI sends for a fresh session. A default here would silently
  // change every request (e.g. gpt-5.5 presets start with "none").
  return {
    type: "object",
    properties: {
      reasoningEffort: {
        type: "string",
        group: "navigation",
        title: "Effort",
        enum: keys,
        enumItemLabels: keys.map(effortLabel),
      },
    },
  }
}

/**
 * Fetch `GET {server.url}/config/providers` from the extension's own managed
 * `opencode serve` child process and map every supported model to a VS Code
 * chat model.
 *
 * The response includes resolved API keys, so callers must never log it.
 */
export async function fetchModels(server: ServerConfig): Promise<OpenCodeModelInfo[]> {
  const headers: Record<string, string> = { Accept: "application/json" }
  if (server.password !== "") {
    headers.Authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`
  }
  const url = `${server.url.replace(/\/+$/, "")}/config/providers`
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`opencode server responded with HTTP ${response.status}`)
  const payload: unknown = await response.json()
  if (!isRecord(payload) || !Array.isArray(payload.providers)) {
    throw new Error("opencode server returned an unexpected /config/providers payload")
  }

  const models: OpenCodeModelInfo[] = []
  for (const provider of payload.providers) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue
    const providerID = typeof provider.id === "string" ? provider.id : ""
    const providerName = typeof provider.name === "string" && provider.name !== "" ? provider.name : providerID
    const providerOptions = isRecord(provider.options) ? provider.options : {}
    for (const [modelID, model] of Object.entries(provider.models)) {
      if (!isRecord(model) || !isRecord(model.api)) continue
      const npm = typeof model.api.npm === "string" ? model.api.npm : ""
      if (!supportedNpm.includes(npm as SupportedNpm)) continue
      if (model.status === "deprecated") continue
      const modelAPIid = typeof model.api.id === "string" ? model.api.id : ""
      if (modelAPIid === "") continue
      const context = finite(model.limit?.context)
      const output = finite(model.limit?.output)
      if (context === undefined || output === undefined) continue

      const name = typeof model.name === "string" && model.name !== "" ? model.name : model.id ?? modelID
      const variants = variantsOf(model.variants)
      const apiKey =
        typeof providerOptions.apiKey === "string" && providerOptions.apiKey !== ""
          ? providerOptions.apiKey
          : typeof provider.key === "string" && provider.key !== ""
            ? provider.key
            : undefined
      const ref: OpenCodeModelRef = {
        providerID,
        modelID: modelAPIid,
        npm: npm as SupportedNpm,
        apiURL: resolvedBaseURL(providerOptions, model.api.url),
        apiKey,
        oauth: providerID === "openai" && apiKey === OAUTH_DUMMY_KEY,
        headers: { ...stringRecord(providerOptions.headers), ...stringRecord(model.headers) },
        context,
        output,
        modelOptions: isRecord(model.options) ? model.options : {},
        providerOptions,
        variants,
        hookModel: { ...model, id: model.id ?? modelID, providerID },
      }
      const capabilities = isRecord(model.capabilities) ? model.capabilities : {}
      models.push({
        id: `${providerID}/${model.id ?? modelID}`,
        name: String(name),
        family: typeof model.family === "string" && model.family !== "" ? model.family : providerID,
        version: typeof model.release_date === "string" && model.release_date !== "" ? model.release_date : "1",
        // opencode's limit.context is the whole window; VS Code adds the output budget on top.
        maxInputTokens: context > output ? context - output : context,
        maxOutputTokens: output,
        capabilities: {
          imageInput: capabilities.attachment === true,
          toolCalling: capabilities.toolcall === true,
        },
        tooltip: `${providerName} (via opencode)`,
        detail: `${providerName} · ${model.id ?? modelID}`,
        configurationSchema: configurationSchemaFor(variants),
        opencode: ref,
      })
    }
  }
  return models
}

/** IDs only, used to detect changes between polls. */
export const modelIdSignature = (models: readonly OpenCodeModelInfo[]): string =>
  models.map((model) => model.id).sort().join("\n")