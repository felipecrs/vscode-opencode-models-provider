import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import type * as vscode from "vscode"
import type { OpenCodeModelInfo, ServerConfig } from "./discovery"

type Hook = (input: any, output: any) => Promise<void> | void
type Hooks = Record<string, unknown>

/** Options and headers that opencode plugins add to a request. */
export interface HookExtras {
  readonly options: Record<string, any>
  readonly headers: Record<string, string>
  /** Sampling parameters after the hooks, in the shape of VS Code's `modelOptions`. */
  readonly generation: Record<string, number | undefined>
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// A plain `import()` in the CJS bundle would be rewritten into `require`.
const LOAD_TIMEOUT_MS = 5_000
const HOOK_TIMEOUT_MS = 2_000

const withTimeout = <T>(promise: Promise<T> | T, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    Promise.resolve(promise).then(
      (value) => (clearTimeout(timer), resolve(value)),
      (error) => (clearTimeout(timer), reject(error)),
    )
  })

const nativeImport = new Function("url", "return import(url)") as (url: string) => Promise<Record<string, unknown>>

/** Plugin factories exported by an opencode plugin module, in its supported shapes. */
const factoriesOf = (mod: Record<string, unknown>): Function[] => {
  const server = isRecord(mod.default) ? mod.default.server : undefined
  if (typeof server === "function") return [server]
  return [...new Set(Object.values(mod).filter((value): value is Function => typeof value === "function"))]
}

async function loadFilePlugin(spec: string, options: unknown, serverUrl: string): Promise<Hooks[]> {
  // A data URL is always parsed as ESM, whatever package.json says near the file.
  // It cannot resolve relative or bare imports: plugins must be self-contained.
  const source = await readFile(fileURLToPath(spec), "utf8")
  const mod = await nativeImport(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)
  const input = { directory: homedir(), worktree: homedir(), project: {}, serverUrl: new URL(serverUrl) }
  const hooks: Hooks[] = []
  for (const factory of factoriesOf(mod)) {
    const result = await withTimeout(factory(input, options), LOAD_TIMEOUT_MS, "plugin factory")
    if (isRecord(result)) hooks.push(result)
  }
  return hooks
}

/**
 * The `chat.params` and `chat.headers` hooks of the opencode plugins, run on
 * every request the way opencode's own session runtime does, so the gateway
 * sees the same headers and cache keys as from opencode.
 *
 * Only local `.js`/`.mjs` plugins load: npm plugins need opencode's installer
 * and `.ts` ones its bundler. Plugins that fail to load or to run are skipped.
 */
export class ChatHooks {
  private constructor(
    private readonly hooks: readonly Hooks[],
    private readonly log: (message: string) => void,
  ) {}

  /**
   * `allow` filters plugin files: a workspace's own opencode.json can name a
   * plugin, so untrusted workspaces must not get theirs executed.
   */
  static async load(
    server: ServerConfig,
    allow: (file: string) => boolean = () => true,
    log: (message: string) => void = () => {},
  ): Promise<ChatHooks> {
    const response = await fetch(`${server.url.replace(/\/+$/, "")}/config`, {
      headers: {
        Accept: "application/json",
        ...(server.password !== "" && {
          Authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
        }),
      },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`opencode server responded with HTTP ${response.status}`)
    const config: unknown = await response.json()
    const entries: unknown[] = isRecord(config) && Array.isArray(config.plugin) ? config.plugin : []
    const loaded = await Promise.all(
      entries.map(async (entry) => {
        const [spec, options] = Array.isArray(entry) ? entry : [entry]
        if (typeof spec !== "string" || !spec.startsWith("file://") || !/\.m?js$/.test(spec)) return []
        if (!allow(fileURLToPath(spec))) {
          log(`plugin ${spec} skipped: it lives in an untrusted workspace`)
          return []
        }
        return withTimeout(loadFilePlugin(spec, options, server.url), LOAD_TIMEOUT_MS, "plugin load").catch((error) => {
          log(`plugin ${spec} failed to load: ${error instanceof Error ? error.message : String(error)}`)
          return []
        })
      }),
    )
    return new ChatHooks(loaded.flat(), log)
  }

  private async trigger<T>(name: string, input: unknown, output: T): Promise<T> {
    for (const hooks of this.hooks) {
      const hook = hooks[name]
      if (typeof hook !== "function") continue
      try {
        await withTimeout((hook as Hook)(input, output), HOOK_TIMEOUT_MS, name)
      } catch (error) {
        // A faulty plugin must not break chat requests.
        this.log(`plugin hook ${name} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return output
  }

  async run(
    model: OpenCodeModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    modelOptions: Record<string, any>,
    sampling: Record<string, number | undefined> = {},
  ): Promise<HookExtras> {
    const ref = model.opencode
    // VS Code gives providers no chat id. The first message alone is usually
    // the shared instructions prompt, so the first two identify a conversation.
    const text = (message: vscode.LanguageModelChatRequestMessage): string =>
      message.content.map((part: unknown) => (isRecord(part) && "value" in part ? String(part.value) : "")).join("")
    const first = messages.slice(0, 2).map(text).join("\n")
    const sessionID = `ses_${createHash("sha256").update(first).digest("hex").slice(0, 26)}`
    const input = {
      sessionID,
      agent: "build",
      model: ref.hookModel,
      provider: { source: "config", info: { id: ref.providerID }, options: ref.providerOptions },
      message: {
        id: sessionID,
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: "build",
        model: { providerID: ref.providerID, modelID: ref.modelID },
      },
    }
    const params = await this.trigger("chat.params", input, {
      temperature: sampling.temperature,
      topP: sampling.topP,
      topK: sampling.topK,
      maxOutputTokens: sampling.maxOutputTokens,
      options: { ...modelOptions },
    })
    const headers = await this.trigger("chat.headers", input, { headers: {} as Record<string, string> })
    const stringHeaders = Object.fromEntries(
      Object.entries(headers.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    )
    const { temperature, topP, topK, maxOutputTokens } = params
    return { options: params.options, headers: stringHeaders, generation: { temperature, topP, topK, maxOutputTokens } }
  }
}
