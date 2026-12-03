/**
 * Runtime-only stub of the API surface from "vscode" that src/provider.ts
 * touches. Only used by the smoke bundle, never shipped.
 */
export class LanguageModelTextPart {
  constructor(readonly value: string) {}
}

export class LanguageModelThinkingPart {
  constructor(readonly value: string, readonly id?: string, readonly metadata?: Record<string, any>) {}
}

export class LanguageModelDataPart {
  constructor(readonly data: Uint8Array, readonly mimeType: string) {}

  static json(value: unknown, mimeType = "text/x-json"): LanguageModelDataPart {
    return new LanguageModelDataPart(Buffer.from(JSON.stringify(value), "utf8"), mimeType)
  }
}

export class LanguageModelToolCallPart {
  constructor(readonly callId: string, readonly name: string, readonly input: object) {}
}

export class LanguageModelToolResultPart {
  constructor(readonly callId: string, readonly content: unknown[]) {}
}

export const LanguageModelChatMessageRole = { System: 0, User: 1, Assistant: 2 } as const

export const LanguageModelChatToolMode = { Auto: 1, Required: 2 } as const

export class LanguageModelError extends Error {
  static NotFound(message?: string): LanguageModelError {
    return new LanguageModelError(message, "NotFound")
  }

  static NoPermissions(message?: string): LanguageModelError {
    return new LanguageModelError(message, "NoPermissions")
  }

  static Blocked(message?: string): LanguageModelError {
    return new LanguageModelError(message, "Blocked")
  }

  static RateLimited(message?: string, retryAfter?: number): LanguageModelError {
    return new LanguageModelError(message, "RateLimited", undefined, retryAfter)
  }

  readonly code: string
  readonly retryAfter?: number

  constructor(message?: string, code?: string, cause?: Error, retryAfter?: number) {
    super(message, { cause })
    this.name = "LanguageModelError"
    this.code = code ?? ""
    if (typeof retryAfter === "number" && retryAfter >= 0) {
      this.retryAfter = retryAfter
    }
  }
}

export class EventEmitter<T> {
  private readonly listeners: ((value: T) => void)[] = []
  get event(): (listener: (value: T) => void) => { dispose(): void } {
    return (listener) => {
      this.listeners.push(listener)
      return { dispose: () => {} }
    }
  }
  fire(): void {
    for (const listener of this.listeners) listener(undefined as never)
  }
  dispose(): void {}
}

export type Progress<T> = { report(value: T): void }
