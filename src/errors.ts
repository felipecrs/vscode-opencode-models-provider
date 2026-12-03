import { LLMError, isContextOverflowFailure } from "@opencode-ai/llm"
import type { ProviderErrorEvent } from "@opencode-ai/llm"
import * as vscode from "vscode"
import { OAuthError } from "./oauth"

// @types/vscode lags the shipped API: the constructor and LanguageModelError.RateLimited
// exist at runtime but not in the typings yet, so reach them through one contained cast.
const LanguageModelErrorCtor = vscode.LanguageModelError as unknown as {
  new (message?: string, code?: string, cause?: Error, retryAfter?: number): vscode.LanguageModelError
  RateLimited(message?: string, retryAfter?: number): vscode.LanguageModelError
}

const CONTEXT_OVERFLOW_MESSAGE =
  "The request is too large for this model's context window. Shorten the conversation and try again."

function clean(error: vscode.LanguageModelError): vscode.LanguageModelError {
  // Keep the huge bundled stack out of the error text surfaced to the user.
  error.stack = " "
  return error
}

/**
 * Maps a failed inference attempt to the closest
 * [LanguageModelError](https://code.visualstudio.com/api/references/vscode-api#LanguageModelError)
 * so VS Code and the chat UI can classify it.
 */
export function toChatError(failure: unknown): vscode.LanguageModelError {
  // Failures raised by toChatErrorFromEvent already surface here through the
  // effect fiber: pass the mapped error through unmapped a second time.
  if (failure instanceof vscode.LanguageModelError) {
    return clean(failure)
  }

  if (isContextOverflowFailure(failure)) {
    return clean(new LanguageModelErrorCtor(CONTEXT_OVERFLOW_MESSAGE, "Length"))
  }

  // OAuth resolution failures (missing/expired token) need a re-login, not a retry.
  if (failure instanceof OAuthError) {
    return clean(vscode.LanguageModelError.NoPermissions(failure.message))
  }

  if (failure instanceof LLMError) {
    const reason = failure.reason
    const message = reason.message
    switch (reason._tag) {
      case "Authentication":
        return clean(
          vscode.LanguageModelError.NoPermissions(
            `Authentication with the model provider failed (${reason.kind}): ${message}`,
          ),
        )
      case "ContentPolicy":
        return clean(
          vscode.LanguageModelError.Blocked(`The provider rejected the request (content policy): ${message}`),
        )
      case "RateLimit":
        if (reason.retryAfterMs !== undefined) {
          return clean(LanguageModelErrorCtor.RateLimited(message, Math.round(reason.retryAfterMs / 1000)))
        }
        return clean(new LanguageModelErrorCtor(message, "RateLimited"))
      case "QuotaExceeded":
        return clean(new LanguageModelErrorCtor(message, "QuotaExceeded"))
      case "InvalidRequest":
        return clean(new LanguageModelErrorCtor(message, "BadRequest"))
      case "NoRoute":
        return clean(vscode.LanguageModelError.NotFound(message))
      default:
        // Transport, ProviderInternal, InvalidProviderOutput and UnknownProvider
        // already carry the HTTP status and response body in the message.
        return clean(new LanguageModelErrorCtor(message, "Failed"))
    }
  }

  const text = failure instanceof Error ? failure.message : String(failure)
  return clean(new LanguageModelErrorCtor(text, "Failed"))
}

/** Maps a provider-error stream event the same way. */
export function toChatErrorFromEvent(event: ProviderErrorEvent): vscode.LanguageModelError {
  if (isContextOverflowFailure(event)) {
    return clean(new LanguageModelErrorCtor(CONTEXT_OVERFLOW_MESSAGE, "Length"))
  }
  return clean(new LanguageModelErrorCtor(event.message, "Failed"))
}
