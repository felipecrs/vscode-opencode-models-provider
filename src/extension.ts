import * as path from "node:path"
import * as vscode from "vscode"
import { Layer, ManagedRuntime } from "effect"
import { LLMClient } from "@opencode-ai/llm"
import { fetchLayer } from "@opencode-ai/llm/route"
import type { LLMClientService } from "@opencode-ai/llm"
import { fetchModels, type OpenCodeModelInfo } from "./discovery"
import { OpenCodeProvider, type LLMRuntime } from "./provider"
import { setOAuthDefaults } from "./oauth"
import { ChatHooks } from "./plugins"
import { ManagedServer } from "./server"

const POLL_INTERVAL_MS = 60_000
const RETRY_AFTER_MS = 5_000
const RETRY_BACKOFF_MS_MAX = 30_000

// Minimal subset of the proposed ChatInputNotification; undefined when the
// chatInputNotification proposal is not enabled for this extension.
interface InputNotification {
  severity: number
  message: string
  description: string | undefined
  actions: { label: string; commandId: string; commandArgs?: unknown[] }[]
  autoDismissOnMessage: boolean
  show(): void
  dispose(): void
}
const createInputNotification = (vscode as any).chat?.createInputNotification as
  | ((id: string) => InputNotification)
  | undefined

let runtime: LLMRuntime | undefined
let provider: OpenCodeProvider | undefined
let statusBarItem: vscode.StatusBarItem | undefined
let notification: InputNotification | undefined
let serverUp: boolean | undefined
let pollAbort: vscode.CancellationTokenSource | undefined
let server: ManagedServer | undefined
let chatHooks: { key: string; hooks: Promise<ChatHooks> } | undefined
let output: vscode.OutputChannel | undefined

const insideWorkspace = (file: string): boolean =>
  (vscode.workspace.workspaceFolders ?? []).some((folder) => {
    const relative = path.relative(folder.uri.fsPath, file)
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  })

/** Cached per server run (keyed by its address, which changes on respawn); a failed load is retried. */
const loadChatHooks = async (): Promise<ChatHooks> => {
  if (server === undefined) throw new Error("opencode server manager is disposed")
  const config = await server.ensure()
  const key = `${config.url}\n${config.password}`
  if (chatHooks?.key === key) return chatHooks.hooks
  const hooks = ChatHooks.load(
    config,
    (file) => vscode.workspace.isTrusted || !insideWorkspace(file),
    (message) => output?.appendLine(message),
  )
  const entry = { key, hooks }
  chatHooks = entry
  hooks.catch(() => {
    if (chatHooks === entry) chatHooks = undefined
  })
  return hooks
}

const setStatus = (text: string): void => {
  if (!statusBarItem) return
  statusBarItem.text = text
  statusBarItem.show()
}

interface UpdateOutcome {
  models: OpenCodeModelInfo[]
  error?: Error
}

/** Announces up→down and down→up transitions; happy path stays silent. */
const syncStateIndicator = (error: Error | undefined): void => {
  const up = error === undefined
  if (up === serverUp) return
  const firstObservation = serverUp === undefined
  serverUp = up
  // Only failures announce themselves on the first poll; a healthy startup
  // stays silent, so the recovery banner only appears after a real outage.
  if (notification === undefined || (firstObservation && up)) return
  if (!up) {
    Object.assign(notification, {
      severity: 2,
      message: "opencode server is unreachable",
      description: error!.message,
      actions: [{ label: "Restart server", commandId: "opencodeModelsProvider.restartServer" }],
      autoDismissOnMessage: false,
    })
  } else {
    Object.assign(notification, {
      severity: 0,
      message: "opencode server recovered",
      description: undefined,
      actions: [],
      autoDismissOnMessage: true,
    })
  }
  notification.show()
}

/**
 * Keep both the provider state and the status bar in sync with the managed
 * opencode server; `fetchModels` output contains API keys and is never logged.
 * A dead child process is restarted on the next cycle.
 */
const updateModels = async (): Promise<UpdateOutcome> => {
  const outcome: UpdateOutcome = { models: [] }
  if (server !== undefined) {
    try {
      outcome.models = await fetchModels(await server.ensure())
    } catch (error) {
      outcome.error = error instanceof Error ? error : new Error(String(error))
    }
  }
  if (provider !== undefined && provider.setModels(outcome.models)) {
    provider.fireChange()
  }
  syncStateIndicator(outcome.error)
  if (statusBarItem !== undefined) {
    if (outcome.error !== undefined) {
      setStatus("$(alert) opencode: retrying")
    } else {
      const count = outcome.models.length
      setStatus(count === 0 ? "opencode: no models" : `opencode: ${count} models`)
    }
  }
  return outcome
}

/** Resolves false when polling is cancelled before the delay elapses. */
const sleep = (ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    const token = pollAbort?.token
    if (token === undefined || token.isCancellationRequested) {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      listener.dispose()
      resolve(true)
    }, ms)
    const listener = token.onCancellationRequested(() => {
      clearTimeout(timer)
      listener.dispose()
      resolve(false)
    })
  })

/** Poll loop: quick retries while the server is unreachable, then slow polls. */
async function pollLoop(): Promise<void> {
  let backoff = RETRY_AFTER_MS
  while (pollAbort !== undefined && !pollAbort.token.isCancellationRequested) {
    const outcome = await updateModels()
    if (!(await sleep(outcome.error === undefined ? POLL_INTERVAL_MS : backoff))) return
    backoff =
      outcome.error === undefined ? RETRY_AFTER_MS : Math.min(backoff * 2, RETRY_BACKOFF_MS_MAX)
  }
}

const startPolling = (): void => {
  if (pollAbort !== undefined) pollAbort.cancel()
  pollAbort = new vscode.CancellationTokenSource()
  void pollLoop().finally(() => pollAbort?.dispose())
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  runtime = await ManagedRuntime.make(LLMClient.layer.pipe(Layer.provide(fetchLayer)))
  // Loaded once per server run: a restart or refresh reloads the plugins too.
  provider = new OpenCodeProvider(runtime, () => loadChatHooks())

  // The API signature is non-generic while our provider is typed per model,
  // so this single cast bridges the two declarations.
  context.subscriptions.push(
    vscode.lm.registerLanguageModelChatProvider(
      "opencode-models-provider",
      provider as unknown as vscode.LanguageModelChatProvider,
    ),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand("opencodeModelsProvider.refresh", async () => {
      chatHooks = undefined
      const outcome = await updateModels()
      if (outcome.error !== undefined) {
        vscode.window.showErrorMessage(`opencode: ${outcome.error.message}`)
      } else {
        vscode.window.showInformationMessage(`opencode: ${outcome.models.length} models`)
      }
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand("opencodeModelsProvider.restartServer", async () => {
      server?.restart()
      chatHooks = undefined
      const outcome = await updateModels()
      if (outcome.error !== undefined) {
        vscode.window.showErrorMessage(`opencode: ${outcome.error.message}`)
      }
    }),
  )

  // Throws unless the chatInputNotification proposal is enabled for this
  // extension (see README); without it the indicator stays silent.
  try {
    if (createInputNotification !== undefined) {
      notification = createInputNotification("server-state")
      context.subscriptions.push(notification)
    }
  } catch {
    notification = undefined
  }

  output = vscode.window.createOutputChannel("opencode Models Provider")
  context.subscriptions.push(output)

  server = new ManagedServer()
  context.subscriptions.push(server)

  // Stay in sync with opencode: refreshed OpenAI tokens are written back
  // through the managed server, which owns auth.json.
  setOAuthDefaults({
    persist: async (entry) => {
      const config = await server!.ensure()
      const response = await fetch(config.url.replace(/\/+$/, "") + "/auth/openai", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(config.password !== "" && {
            Authorization: `Basic ${Buffer.from(`opencode:${config.password}`).toString("base64")}`,
          }),
        },
        body: JSON.stringify(entry),
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        throw new Error(`Saving OpenAI credentials failed: HTTP ${response.status}`)
      }
    },
  })

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  context.subscriptions.push(statusBarItem)

  setStatus("opencode: starting...")
  startPolling()
}

export function deactivate(): void {
  // Subscriptions from context were already disposed by VS Code.
  pollAbort?.cancel()
  void runtime?.dispose()
  provider?.dispose()
  server = undefined
}