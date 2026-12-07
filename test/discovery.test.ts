import assert from "node:assert/strict"
import { fetchModels } from "../src/discovery"
import { serve } from "./helpers"

const providers = (limit: { context: number; output: number }) => ({
  providers: [
    {
      id: "p",
      name: "P",
      options: {},
      models: {
        m: { id: "m", name: "M", api: { id: "m", npm: "@ai-sdk/openai-compatible", url: "http://x" }, limit },
      },
    },
  ],
})

const maxInput = async (limit: { context: number; output: number }) => {
  const server = await serve(providers(limit))
  try {
    const [model] = await fetchModels({ url: server.url, password: "" })
    return { input: model.maxInputTokens, output: model.maxOutputTokens, context: model.opencode.context }
  } finally {
    server.close()
  }
}

suite("discovery token limits", () => {
  test("input budget excludes the output budget", async () => {
    assert.deepEqual(await maxInput({ context: 256_000, output: 32_768 }), {
      input: 223_232,
      output: 32_768,
      context: 256_000,
    })
  })

  test("falls back to the whole context when output is not smaller", async () => {
    assert.equal((await maxInput({ context: 8_000, output: 8_000 })).input, 8_000)
    assert.equal((await maxInput({ context: 4_000, output: 8_000 })).input, 4_000)
  })
})
