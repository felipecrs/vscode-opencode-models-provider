import { homedir } from "node:os"
import { existsSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

// Shared module-resolution spec: maps the @opencode-ai/llm and @opencode-ai/schema
// specifiers we import to the TypeScript sources inside a local opencode checkout.
// Everything those sources need at runtime ships in the effect package.

export const sourceRoot = resolve(process.env.OPENCODE_SOURCE ?? `${homedir()}/repos/opencode`)

const llmPackage = `${sourceRoot}/packages/llm`
const schemaPackage = `${sourceRoot}/packages/schema`

if (!existsSync(`${llmPackage}/src/index.ts`)) {
  console.error(`opencode sources not found at ${sourceRoot}. Set OPENCODE_SOURCE to your opencode checkout (v1 branch).`)
  process.exit(1)
}

// The 7 vendor facades (bedrock stays out).
export const tsAliases = {
  "@opencode-ai/llm": `${llmPackage}/src/index.ts`,
  "@opencode-ai/llm/route": `${llmPackage}/src/route/index.ts`,
  "@opencode-ai/llm/providers/anthropic": `${llmPackage}/src/providers/anthropic.ts`,
  "@opencode-ai/llm/providers/azure": `${llmPackage}/src/providers/azure.ts`,
  "@opencode-ai/llm/providers/google": `${llmPackage}/src/providers/google.ts`,
  "@opencode-ai/llm/providers/openai": `${llmPackage}/src/providers/openai.ts`,
  "@opencode-ai/llm/providers/openai-compatible": `${llmPackage}/src/providers/openai-compatible.ts`,
  "@opencode-ai/llm/providers/openrouter": `${llmPackage}/src/providers/openrouter.ts`,
  "@opencode-ai/llm/providers/xai": `${llmPackage}/src/providers/xai.ts`,
  "@opencode-ai/schema": `${schemaPackage}/src/index.ts`,
  "@opencode-ai/schema/llm": `${schemaPackage}/src/llm.ts`,
}

// The opencode sources live outside this project, so bare "effect" imports
// inside them would not resolve: modules are found by walking up from the
// importing file. These mappings pin them to this project's node_modules.
// The targets are real runtime dist files: tsc picks up the sibling .d.ts,
// and bun (which also reads this generated config at runtime) resolves the
// .js itself, so type-only targets would break the direct-run smoke suite.
// TypeScript 7 dropped baseUrl, so relative targets must be "./"-prefixed.
// The opencode sources live outside this project, so bare "effect" imports
// inside them would not resolve: tsc walks up from the importing file and
// finds no node_modules in the opencode checkout. These mappings pin them
// to this project's effect package. TypeScript 7 stopped finding the
// sibling .d.ts of a .js-pinned path, so the targets are declaration files;
// bun never uses these entries (the build and smoke resolvers call
// Bun.resolveSync on the package specifier instead).
const effectTypeAliases = {
  effect: ["./node_modules/effect/dist/index.d.ts"],
  "effect/Option": ["./node_modules/effect/dist/Option.d.ts"],
  "effect/unstable/http": ["./node_modules/effect/dist/unstable/http/index.d.ts"],
  "effect/unstable/encoding/Sse": ["./node_modules/effect/dist/unstable/encoding/Sse.d.ts"],
}

// Only generate the file when run directly; importers (build.mjs,
// preload.ts) reuse the maps without a filesystem side effect.
if (import.meta.main) {
  writeFileSync(
    "tsconfig.paths.json",
    `${JSON.stringify(
      {
        compilerOptions: {
          paths: {
            ...Object.fromEntries(Object.entries(tsAliases).map(([specifier, target]) => [specifier, [target]])),
            ...effectTypeAliases,
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  console.log(`wrote tsconfig.paths.json using opencode sources at ${sourceRoot}`)
}