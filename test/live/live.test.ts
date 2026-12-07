import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import * as vscode from "vscode"
import { fetchModels, type OpenCodeModelInfo } from "../../src/discovery"
import { ManagedServer } from "../../src/server"
import { live } from "./env"

const report: Record<string, unknown>[] = []
const record = (entry: Record<string, unknown>): void => {
  report.push(entry)
  console.log(`LIVE ${JSON.stringify(entry)}`)
}

interface Outcome {
  text: string
  reasoning: string
  ms: number
  firstPartMs?: number
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
}

async function ask(
  model: vscode.LanguageModelChat,
  prompt: string,
  options: { effort?: string; maxOutputTokens?: number; timeoutMs?: number } = {},
): Promise<Outcome> {
  const started = Date.now()
  const source = new vscode.CancellationTokenSource()
  const timer = setTimeout(() => source.cancel(), options.timeoutMs ?? 120_000)
  try {
    const response = await model.sendRequest(
      [vscode.LanguageModelChatMessage.User(prompt)],
      {
        ...(options.effort !== undefined && { modelConfiguration: { reasoningEffort: options.effort } }),
        ...(options.maxOutputTokens !== undefined && { modelOptions: { maxOutputTokens: options.maxOutputTokens } }),
      } as vscode.LanguageModelChatRequestOptions,
      source.token,
    )
    const outcome: Outcome = { text: "", reasoning: "", ms: 0 }
    for await (const part of response.stream as AsyncIterable<unknown>) {
      outcome.firstPartMs ??= Date.now() - started
      if (part instanceof vscode.LanguageModelTextPart) outcome.text += part.value
      else if (part instanceof vscode.LanguageModelDataPart && part.mimeType === "usage") {
        outcome.usage = JSON.parse(Buffer.from(part.data).toString())
      } else if (typeof (part as { value?: unknown }).value === "string") {
        outcome.reasoning += (part as { value: string }).value
      }
    }
    outcome.ms = Date.now() - started
    return outcome
  } finally {
    clearTimeout(timer)
    source.dispose()
  }
}

/** Generic, deterministic filler: its only job is to be a long, stable prefix. */
const filler = (approxTokens: number): string =>
  Array.from({ length: Math.ceil(approxTokens / 22) }, (_, index) => `Line ${index}: item ${index * 7} is recorded in table ${index % 13}.`).join("\n")

suite("live", function () {
  this.timeout(live.reasoningTimeoutMs + 60_000)
  let model: vscode.LanguageModelChat
  let server: ManagedServer
  let info: OpenCodeModelInfo | undefined

  suiteSetup(async function () {
    if (!live.enabled) return this.skip()
    await vscode.extensions.getExtension("local.opencode-models-provider")?.activate()
    const deadline = Date.now() + 60_000
    let models: vscode.LanguageModelChat[] = []
    while (Date.now() < deadline) {
      models = await vscode.lm.selectChatModels({ vendor: "opencode-models-provider" })
      if (models.length > 0) break
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
    assert.ok(models.length > 0, "the extension lists no opencode models")
    const wanted = live.model.toLowerCase()
    const found = wanted === "" ? models[0] : models.find((m) => `${m.id} ${m.name}`.toLowerCase().includes(wanted))
    assert.ok(found, `no model matches OPENCODE_LIVE_MODEL=${live.model}; available: ${models.map((m) => m.id).join(", ")}`)
    model = found
    // opencode's first start can be slow: retry the one-off ground-truth fetch.
    server = new ManagedServer()
    for (let attempt = 1; attempt <= 3 && info === undefined; attempt++) {
      info = await fetchModels(await server.ensure())
        .then((list) => list.find((m) => m.id === model.id))
        .catch(() => undefined)
    }
    console.log(`LIVE model ${model.id}`)
  })

  suiteTeardown(() => {
    server?.dispose()
    const root = vscode.extensions.getExtension("local.opencode-models-provider")?.extensionPath
    if (report.length > 0 && root !== undefined) {
      fs.mkdirSync(path.join(root, "out"), { recursive: true })
      fs.writeFileSync(path.join(root, "out", "live-report.json"), JSON.stringify(report, null, 2))
    }
  })

  test("reports the context window the way opencode defines it", async () => {
    assert.ok(info, `opencode does not list ${model.id}`)
    assert.equal(model.maxInputTokens, info.opencode.context - info.opencode.output)
    assert.equal(model.maxInputTokens + info.opencode.output, info.opencode.context)
    record({ test: "limits", id: model.id, maxInputTokens: model.maxInputTokens, context: info.opencode.context })
  })

  test("answers a short prompt and finishes", async () => {
    const outcome = await ask(model, "Reply with the single word: pong", { maxOutputTokens: 2_000 })
    assert.ok(outcome.text.trim().length > 0, "empty answer")
    record({ test: "short", ms: outcome.ms, firstPartMs: outcome.firstPartMs, usage: outcome.usage })
  })

  test("reports usage with cached tokens", async function () {
    const outcome = await ask(model, "Reply with the single word: ok", { maxOutputTokens: 2_000 })
    if (outcome.usage === undefined) return this.skip()
    assert.ok(outcome.usage.prompt_tokens !== undefined && outcome.usage.completion_tokens !== undefined)
    assert.ok(outcome.usage.prompt_tokens_details !== undefined, "usage has no prompt_tokens_details")
  })

  test("reuses the prompt cache for a shared prefix", async function () {
    const prefix = `Reference table follows. Answer briefly.\n${filler(live.cachePrefixTokens)}\n`
    const first = await ask(model, `${prefix}Question: how many lines mention table 3? Say only a number.`, { maxOutputTokens: 4_000 })
    if (first.usage === undefined) return this.skip()
    // The cache is best effort: allow a few attempts for it to warm up.
    let best = 0
    let last = first
    for (let attempt = 1; attempt <= 3 && best < 0.5; attempt++) {
      last = await ask(model, `${prefix}Question: how many lines mention table ${attempt}? Say only a number.`, {
        maxOutputTokens: 4_000,
      })
      const prompt = last.usage?.prompt_tokens ?? 0
      best = Math.max(best, prompt > 0 ? (last.usage?.prompt_tokens_details?.cached_tokens ?? 0) / prompt : 0)
    }
    record({ test: "cache", firstUsage: first.usage, lastUsage: last.usage, bestCachedShare: best })
    assert.ok(best >= 0.5, `second and later requests reused only ${(best * 100).toFixed(0)}% of the shared prefix`)
  })

  test("a long reasoning request ends with an answer, never silently", async function () {
    const efforts = Object.keys(info?.opencode.variants ?? {})
    const strongest = ["max", "xhigh", "high", "medium", "low", "minimal"].find((name) => efforts.includes(name))
    const effort = live.effort !== "" ? live.effort : (strongest ?? efforts[0])
    for (let run = 1; run <= live.repeat; run++) {
      let outcome: Outcome | undefined
      let failure: string | undefined
      try {
        outcome = await ask(
          model,
          "Think step by step and be thorough. Six people sit in a row and three of them insist on not sitting next to each other. " +
            "Count the valid arrangements, double-check by a second method, then give the final number on its own line.",
          { effort, timeoutMs: live.reasoningTimeoutMs },
        )
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      }
      record({
        test: "reasoning",
        run,
        effort,
        ms: outcome?.ms,
        firstPartMs: outcome?.firstPartMs,
        reasoningChars: outcome?.reasoning.length,
        answerChars: outcome?.text.length,
        usage: outcome?.usage,
        failure,
      })
      assert.equal(failure, undefined, `run ${run} at effort ${effort} failed: ${failure}`)
      assert.ok((outcome?.text.trim().length ?? 0) > 0, `run ${run} at effort ${effort} ended without an answer`)
    }
  })
})
