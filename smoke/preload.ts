import { resolve } from "node:path"
import { mock } from "bun:test"
import * as vscode from "./vscode-stub"
import { tsAliases } from "../scripts/paths.mjs"

// The smoke suite runs under plain `bun`, outside the extension host: the
// `vscode` import is swapped for the class stub in vscode-stub.ts.
mock.module("vscode", () => vscode)

const projectRoot = resolve(import.meta.dir, "..")

// Direct-run resolution: the @opencode-ai aliases point at TypeScript sources
// in the opencode checkout, and bare effect imports from those sources
// resolve against this project's node_modules (the checkout has none).
Bun.plugin({
  name: "opencode-smoke-resolver",
  setup(builder) {
    builder.onResolve({ filter: /^@opencode-ai\// }, (args) => {
      const alias = tsAliases[args.path]
      return alias === undefined ? undefined : { path: resolve(alias) }
    })
    builder.onResolve({ filter: /^effect($|\/)/ }, (args) => ({
      path: Bun.resolveSync(args.path, { paths: [projectRoot] }),
    }))
  },
})