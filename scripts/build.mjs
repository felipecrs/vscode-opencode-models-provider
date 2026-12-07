import { mkdirSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { sourceRoot, tsAliases } from "./paths.mjs"

const projectRoot = resolve(import.meta.dir, "..")

rmSync("out", { recursive: true, force: true })
mkdirSync("out", { recursive: true })

// Bundle-time resolution: the @opencode-ai aliases target TypeScript sources
// in the opencode checkout, and bare effect imports from those sources
// resolve against this project's node_modules (the checkout has none).
//
// effect's dist also ships `import.meta?.env` (bun-specific): onLoad rewrites
// it away so the CJS bundle parses under the extension host's Node.
const opencodeResolver = {
  name: "opencode-resolver",
  setup(builder) {
    builder.onResolve({ filter: /^(@opencode-ai\/|effect($|\/))/ }, (args) => {
      const alias = tsAliases[args.path]
      if (alias !== undefined) return { path: resolve(alias) }
      if (args.path.startsWith("effect")) {
        return { path: Bun.resolveSync(args.path, { paths: [projectRoot] }) }
      }
      return undefined
    })
    builder.onLoad({ filter: /[\/\\]node_modules[\/\\]effect[\/\\]dist[\/\\]/ }, (args) => {
      if (!args.path.endsWith(".js")) return undefined
      const code = Bun.file(args.path).text().then((source) => {
        if (!source.includes("import.meta")) return { contents: source, loader: "js" }
        const rewritten = source.replaceAll("import.meta?.env", "undefined")
        if (rewritten !== source) return { contents: rewritten, loader: "js" }
        throw new Error(
          `unhandled 'import.meta' usage in effect dist: ${args.path} — extend the rewrite in scripts/build.mjs`,
        )
      })
      return code
    })
  },
}

const common = {
  outdir: "out",
  format: "cjs",
  target: "node",
  external: ["vscode"],
  sourcemap: "linked",
  throw: true,
  plugins: [opencodeResolver],
}

await Bun.build({ ...common, entrypoints: ["src/extension.ts"], root: "src" })
console.log(`bundled out/extension.js using @opencode-ai/llm sources from ${sourceRoot}`)

const testFiles = [...new Bun.Glob("test/**/*.test.ts").scanSync({ cwd: "." })].sort()
if (testFiles.length > 0) {
  await Bun.build({ ...common, entrypoints: testFiles, root: "test" })
  console.log(`bundled ${testFiles.length} test file(s) to out/`)
}