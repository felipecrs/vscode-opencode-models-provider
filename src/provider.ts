import * as vscode from "vscode"
import { Cause, Effect, Exit, Fiber, ManagedRuntime, Stream } from "effect"
import { LLMClient, LLMEvent } from "@opencode-ai/llm"
import type { LLMClientService, LLMRequest } from "@opencode-ai/llm"
import type { OpenCodeModelInfo } from "./discovery"
import { modelIdSignature } from "./discovery"
import { toChatError, toChatErrorFromEvent } from "./errors"
import { resolveOpenAiOAuth } from "./oauth"
import type { ChatHooks } from "./plugins"
import { buildRequest, requestOptions } from "./request"

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// Rendered through the proposed UI when available; on VS Code builds without
// it the report is a no-op for the chat, so reasoning silently degrades.
const ThinkingPart = (vscode as any).LanguageModelThinkingPart as
  | (new (value: string, id?: string, metadata?: Record<string, any>) => vscode.LanguageModelResponsePart)
  | undefined

// Vision models charge roughly (width*height)/750 tokens per image. PNG
// dimensions sit at fixed offsets in the IHDR chunk; other formats fall back
// to the typical cost of a medium screenshot.
const imageTokens = (data: Uint8Array, mime: string): number => {
  const png =
    mime === "image/png" &&
    data.length > 24 &&
    data[12] === 0x49 &&
    data[13] === 0x48 &&
    data[14] === 0x44 &&
    data[15] === 0x52
  if (!png) return 1600
  const width = (data[16]! << 24) | (data[17]! << 16) | (data[18]! << 8) | data[19]!
  const height = (data[20]! << 24) | (data[21]! << 16) | (data[22]! << 8) | data[23]!
  return width > 0 && height > 0 ? (width * height) / 750 : 1600
}

/** The effect runtime type created in extension.ts from the fetch executor. */
export type LLMRuntime = ManagedRuntime.ManagedRuntime<LLMClientService, never>

/**
 * Streams an `@opencode-ai/llm` request: converts package events into VS Code
 * response parts and settles when the fiber finishes or the chat is cancelled.
 */
const streamResponse = (
  runtime: LLMRuntime,
  request: LLMRequest,
  progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  token: vscode.CancellationToken,
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    let thinkingActive = false
    let finished = false
    let produced = false
    const handleEvent = (event: LLMEvent): Effect.Effect<void, Error> => {
      if (LLMEvent.is.textDelta(event)) {
        if (thinkingActive) {
          thinkingActive = false
          if (ThinkingPart) progress.report(new ThinkingPart("", "", { vscode_reasoning_done: true }))
        }
        if (event.text !== "") {
          produced = true
          progress.report(new vscode.LanguageModelTextPart(event.text))
        }
        return Effect.void
      }
      if (LLMEvent.is.reasoningDelta(event) && ThinkingPart) {
        thinkingActive = true
        if (event.text !== "") progress.report(new ThinkingPart(event.text, event.id))
        return Effect.void
      }
      if (LLMEvent.is.toolCall(event)) {
        if (thinkingActive) {
          thinkingActive = false
          if (ThinkingPart) progress.report(new ThinkingPart("", "", { vscode_reasoning_done: true }))
        }
        produced = true
        progress.report(
          new vscode.LanguageModelToolCallPart(event.id, event.name, isRecord(event.input) ? event.input : {}),
        )
        return Effect.void
      }
      if (LLMEvent.is.providerError(event)) {
        return Effect.fail(toChatErrorFromEvent(event))
      }
      // The agent host reads a "usage" data part off provider streams and
      // feeds it to the token/credit hover, which otherwise shows zeros for
      // every extension-provided model.
      if (LLMEvent.is.stepFinish(event) || LLMEvent.is.finish(event)) {
        if (LLMEvent.is.finish(event)) {
          finished = true
          // Hitting the output cap after text is normal; an answer that never
          // started means reasoning consumed the whole output budget.
          if (event.reason === "length" && !produced) {
            return Effect.fail(
              toChatError(
                new Error("The model used its whole output token limit before answering (reasoning too long). Try a lower effort."),
              ),
            )
          }
        }
        if (event.usage !== undefined) {
          progress.report(
            vscode.LanguageModelDataPart.json(
              {
                prompt_tokens: event.usage.inputTokens,
                completion_tokens: event.usage.outputTokens,
                total_tokens: event.usage.totalTokens,
                prompt_tokens_details: { cached_tokens: event.usage.cacheReadInputTokens },
                completion_tokens_details: { reasoning_tokens: event.usage.reasoningTokens },
              },
              "usage",
            ),
          )
        }
        return Effect.void
      }
      // Start/end lifecycle events carry no displayable content.
      return Effect.void
    }

    let cancelled = false
    const fiber = runtime.runFork(Stream.runForEach(LLMClient.stream(request), handleEvent))

    const tokenListener = token.onCancellationRequested(() => {
      // The fiber observer sees the interrupt as a failure but resolves
      // because the cancelled flag is set first.
      cancelled = true
      void runtime.runFork(Fiber.interrupt(fiber))
    })

    fiber.addObserver((exit) => {
      tokenListener.dispose()
      if (Exit.isFailure(exit) && !cancelled) {
        reject(toChatError(Cause.squash(exit.cause)))
      } else if (!cancelled && !finished && !produced) {
        // An empty stream with no finish event was cut off upstream (gateway
        // or proxy timeout, dropped connection); resolving silently makes VS
        // Code report a vague "response interrupted".
        reject(toChatError(new Error("The model stream closed before any answer arrived (no finish event). The connection was likely dropped or timed out upstream.")))
      } else {
        resolve()
      }
    })
  })

/**
 * The VS Code chat provider: model discovery talks to the user's running
 * opencode server, inference goes straight to opencode's provider packages
 * through `@opencode-ai/llm`.
 */
export class OpenCodeProvider implements vscode.LanguageModelChatProvider<OpenCodeModelInfo> {
  private models: OpenCodeModelInfo[] = []
  private readonly changeEmitter = new vscode.EventEmitter<void>()

  constructor(
    private readonly runtime: LLMRuntime,
    private readonly chatHooks?: () => Promise<ChatHooks>,
  ) {}

  /** Returns true when the set of served model ids changed. */
  setModels(models: OpenCodeModelInfo[]): boolean {
    const changed = modelIdSignature(this.models) !== modelIdSignature(models)
    this.models = models
    return changed
  }

  get onDidChangeLanguageModelChatInformation(): vscode.Event<void> {
    return this.changeEmitter.event
  }

  fireChange(): void {
    this.changeEmitter.fire()
  }

  provideLanguageModelChatInformation(): vscode.ProviderResult<OpenCodeModelInfo[]> {
    return this.models
  }

  provideLanguageModelChatResponse(
    model: OpenCodeModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Thenable<void> {
    return (async () => {
      // OAuth-flagged models carry only a placeholder key from discovery;
      // resolve live credentials (refreshing when expired) before the request
      // build, mirroring opencode's codex auth loader.
      try {
        const oauth = model.opencode.oauth === true ? await resolveOpenAiOAuth() : undefined
        const hooks = await this.chatHooks?.().catch(() => undefined)
        const extras = await hooks?.run(
          model,
          messages,
          structuredClone(requestOptions(model.opencode, options.modelConfiguration, messages) ?? {}),
          options.modelOptions,
        )
        const request = buildRequest(model, messages, options, oauth, extras)
        return await streamResponse(this.runtime, request, progress, token)
      } catch (error) {
        throw toChatError(error)
      }
    })()
  }

  provideTokenCount(
    _model: OpenCodeModelInfo,
    text: string | vscode.LanguageModelChatRequestMessage,
  ): Thenable<number> {
    if (typeof text === "string") return Promise.resolve(Math.ceil(text.length / 3))

    const chars = text.content.reduce<number>((sum, part) => {
      if (part instanceof vscode.LanguageModelTextPart) return sum + part.value.length
      if (part instanceof vscode.LanguageModelToolCallPart) return sum + JSON.stringify(part.input).length + part.name.length
      if (part instanceof vscode.LanguageModelDataPart) return sum + imageTokens(part.data, part.mimeType) * 3
      if (part instanceof vscode.LanguageModelToolResultPart) {
        return (
          sum +
          part.content.reduce<number>(
            (inner, item) =>
              inner +
              (item instanceof vscode.LanguageModelTextPart
                ? item.value.length
                : item instanceof vscode.LanguageModelDataPart
                  ? imageTokens(item.data, item.mimeType) * 3
                  : 0),
            0,
          )
        )
      }
      return sum
    }, 0)
    // chars/3 heuristic instead of /4 so code-heavy content over- rather than
    // under-counts: over-estimating only prunes history earlier, while under-
    // estimating causes provider context-overflow errors mid-conversation.
    // Image tokens are pre-multiplied by 3 so the final /3 leaves the raw
    // image cost; everything not understood here just counts as text.
    return Promise.resolve(Math.ceil(chars / 3))
  }

  dispose(): void {
    this.changeEmitter.dispose()
  }
}