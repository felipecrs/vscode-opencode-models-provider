import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { ChatHooks } from "../src/plugins"
import { info, message, ref, serve } from "./helpers"

const model = info(ref())

async function withPlugins<T>(
  files: Record<string, string>,
  extraSpecs: unknown[],
  run: (url: string, dir: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-hooks-"))
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(dir, name), source)
  const specs = [...Object.keys(files).map((name) => pathToFileURL(path.join(dir, name)).href), ...extraSpecs]
  const server = await serve({ plugin: specs })
  try {
    return await run(server.url, dir)
  } finally {
    server.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const load = (url: string, ...rest: Parameters<typeof ChatHooks.load> extends [unknown, ...infer R] ? R : never) =>
  ChatHooks.load({ url, password: "" }, ...rest)

suite("chat hooks", () => {
  test("applies headers and params from named and default exports", async () => {
    await withPlugins(
      {
        "a.js": 'export const A = async () => ({ "chat.headers": async (_i, o) => { o.headers.x = "1" } })',
        "b.js": 'export default async () => ({ "chat.params": async (_i, o) => { o.temperature = 0.3; o.options.k = "v" } })',
        "c.js": 'export default { id: "c", server: async () => ({ "chat.headers": async (_i, o) => { o.headers.y = "2" } }) }',
      },
      [],
      async (url) => {
        const extras = await (await load(url)).run(model, [message("hi")], { base: true }, { topP: 0.9 })
        assert.deepEqual({ x: extras.headers.x, y: extras.headers.y }, { x: "1", y: "2" })
        assert.deepEqual(extras.options, { base: true, k: "v" })
        assert.deepEqual(extras.generation, { temperature: 0.3, topP: 0.9, topK: undefined, maxOutputTokens: undefined })
      },
    )
  })

  test("hands plugins the model and a conversation-stable session id", async () => {
    await withPlugins(
      { "s.js": 'export default async () => ({ "chat.headers": async (i, o) => { o.headers.s = i.sessionID; o.headers.n = i.model.api.npm } })' },
      [],
      async (url) => {
        const hooks = await load(url)
        const run = (...texts: string[]) => hooks.run(model, texts.map((t) => message(t)), {})
        const first = await run("instructions", "question one")
        const again = await run("instructions", "question one", "answer", "question two")
        const other = await run("instructions", "another chat")
        assert.match(first.headers.s, /^ses_[0-9a-f]{26}$/)
        assert.equal(first.headers.s, again.headers.s)
        assert.notEqual(first.headers.s, other.headers.s)
        assert.equal(first.headers.n, "@ai-sdk/openai-compatible")
      },
    )
  })

  test("sends the headers opencode itself sends: session affinity and its user agent", async () => {
    const server = await serve({ plugin: [], version: "1.2.3" })
    try {
      const hooks = await load(server.url)
      const { headers } = await hooks.run(info(ref({ headers: { "x-coding-tool": "t" } })), [message("hi")], {})
      assert.match(headers["x-session-affinity"], /^ses_[0-9a-f]{26}$/)
      assert.equal(headers["X-Session-Id"], headers["x-session-affinity"])
      assert.equal(headers["x-opencode-session-id"], headers["x-session-affinity"])
      assert.equal(headers["x-coding-tool"], "t")
      assert.equal(headers["User-Agent"], "opencode/1.2.3")
    } finally {
      server.close()
    }
  })

  test("drops non-string headers", async () => {
    await withPlugins(
      { "h.js": 'export default async () => ({ "chat.headers": async (_i, o) => { o.headers.ok = "1"; o.headers.bad = 2 } })' },
      [],
      async (url) => {
        const headers = (await (await load(url)).run(model, [message("hi")], {})).headers
        assert.equal(headers.ok, "1")
        assert.equal(headers.bad, undefined)
      },
    )
  })

  test("does not share option objects between requests", async () => {
    await withPlugins(
      { "m.js": 'export default async () => ({ "chat.params": async (_i, o) => { o.options.list.push(1) } })' },
      [],
      async (url) => {
        const hooks = await load(url)
        const shared = { list: [] as number[] }
        await hooks.run(model, [message("hi")], structuredClone(shared))
        assert.deepEqual(shared.list, [])
      },
    )
  })

  test("skips npm, typescript and missing plugins, logging the failures", async () => {
    const logs: string[] = []
    await withPlugins(
      {
        "ok.js": 'export default async () => ({ "chat.headers": async (_i, o) => { o.headers.ok = "1" } })',
        "broken.js": "export default async () => { throw new Error('boom') }",
        "syntax.js": "export default (",
      },
      ["some-npm-plugin@1.0.0", "file:///nowhere/plugin.ts", "file:///nowhere/missing.js"],
      async (url) => {
        const hooks = await load(url, () => true, (line) => logs.push(line))
        assert.equal((await hooks.run(model, [message("hi")], {})).headers.ok, "1")
      },
    )
    assert.ok(logs.some((line) => line.includes("broken.js") && line.includes("boom")), logs.join("\n"))
    assert.ok(logs.some((line) => line.includes("missing.js")))
    assert.ok(logs.some((line) => line.includes("syntax.js")))
  })

  test("skips plugins the allow filter rejects", async () => {
    const logs: string[] = []
    await withPlugins(
      { "w.js": 'export default async () => ({ "chat.headers": async (_i, o) => { o.headers.w = "1" } })' },
      [],
      async (url) => {
        const hooks = await load(url, () => false, (line) => logs.push(line))
        assert.equal((await hooks.run(model, [message("hi")], {})).headers.w, undefined)
      },
    )
    assert.ok(logs.some((line) => line.includes("untrusted")))
  })

  test("a throwing or hanging hook neither breaks nor blocks the request", async function () {
    this.timeout(15_000)
    await withPlugins(
      {
        "t.js": 'export default async () => ({ "chat.headers": async () => { throw new Error("hook boom") } })',
        "h.js": 'export default async () => ({ "chat.headers": () => new Promise(() => {}) })',
        "ok.js": 'export default async () => ({ "chat.headers": async (_i, o) => { o.headers.ok = "1" } })',
      },
      [],
      async (url) => {
        const started = Date.now()
        const extras = await (await load(url)).run(model, [message("hi")], {})
        assert.equal(extras.headers.ok, "1")
        assert.ok(Date.now() - started < 6_000)
      },
    )
  })

  test("fails to load when the server config is unavailable", async () => {
    await assert.rejects(ChatHooks.load({ url: "http://127.0.0.1:1", password: "" }))
  })
})
