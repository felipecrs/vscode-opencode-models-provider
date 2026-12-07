# opencode Models Provider for Copilot Chat

> Unofficial. Not affiliated with opencode or GitHub.

Your [opencode](https://github.com/sst/opencode) models, in VS Code's chat model picker.

Whatever you configured in opencode (providers, API keys, base URLs, headers, and anything a managed config adds) shows up as models in Copilot Chat. Configure them once, in opencode. There is nothing to enter again in VS Code.

It uses VS Code's
[language model provider API](https://code.visualstudio.com/api/extension-guides/ai/language-model-chat-provider).

## How it differs from other extensions

| Other extensions | This one |
| --- | --- |
| Add opencode's own cloud gateways (Zen, Go) with a key you paste into VS Code | Reads the providers you already have in opencode, whatever they are |
| Drive an opencode session and use opencode as the agent, Copilot as the UI | Copilot keeps its own agent loop, tools and prompts: requests go straight to your provider, with no opencode session in between |
| Generic bring-your-own-endpoint providers where you re-type endpoints, keys and models | No settings at all; the model list follows your opencode config |
| The official opencode extension launches a terminal | Adds models to Copilot Chat; nothing else |

Also: model variants (reasoning effort and similar) appear as the model's configuration in the picker, and OpenAI models signed in through opencode's OAuth work.

## How it works

The extension manages its own opencode server; you never run or configure one:

- on activation it spawns `opencode serve --port 0 --hostname 127.0.0.1` as a child process, secured with a per-session generated Basic auth password
- it reads models from `GET /config/providers` (repolled every 60s, plus an `opencode: Refresh Models` command), so config changes are picked up automatically
- it sends chat requests to providers through opencode's own `@opencode-ai/llm` TypeScript sources, aliased from a local opencode checkout (v1 branch)
- the child process is killed when VS Code exits, and restarted whenever it dies

Everything in this project runs on [bun](https://bun.sh): package manager, test runner, bundler and script runtime. `mise.toml` provides bun and a node for tools that still need one.

## Requirements

- VS Code 1.140 or newer
- the `opencode` CLI (v1) on your `PATH`
- to build: [mise](https://mise.jdx.dev/) and a checkout of opencode at `~/repos/opencode` on the `v1` branch (override with the `OPENCODE_SOURCE` env var). `@opencode-ai/llm` is not published to npm, so the build bundles its sources, under opencode's own MIT license.

## Build and install

```sh
mise exec -- bun install
mise exec -- bun run typecheck
mise exec -- bun run package
code --install-extension opencode-models-provider-0.1.0.vsix --force
```

Then open Chat and pick a model from the `opencode` provider.

Status bar: `opencode: N models` when working, `opencode: no models` when the server has no supported models, `opencode: retrying` while the server is starting or dead.

## Tests

```sh
mise exec -- bun run smoke       # fake servers, no VS Code
mise exec -- bun run test        # unit and integration tests in a VS Code host
mise exec -- bun run test:live   # real requests through your own opencode setup
```

`test` and `test:live` download VS Code once into `.vscode-test/`. Set `VSCODE_TEST_EXECUTABLE` to an installed VS Code to skip that.

The live suite checks, against whichever model you choose: the reported context window, a short answer, usage and cached-token reporting, prompt-cache reuse for a shared prefix, and a long reasoning request at the strongest effort. Each step prints a `LIVE {...}` line with timings and token usage, and the run writes `out/live-report.json`. It sends real requests, so it only runs with `OPENCODE_LIVE=1`.

Configure it with environment variables or a gitignored `.env.live` file; `.env.live.example` lists every setting, including the model to use (`OPENCODE_LIVE_MODEL`), the effort and a repeat count for hunting intermittent failures. Nothing about a model, URL or provider is hardcoded.

## Server state notifications

When the server dies, an Error chat-input notification appears with a `Restart server` action; a recovery banner shows once when it comes back and dismisses itself on the next message. This needs the `chatInputNotification` proposed API, added to `~/.vscode/argv.json` (restart VS Code afterwards):

```json
{ "enable-proposed-api": ["local.opencode-models-provider"] }
```

Without it the status bar still works; only the in-chat banners are unavailable (the extension skips them silently).

## Supported providers

The extension speaks the provider facades opencode itself registers: `openai`, `azure`, `anthropic`, `google`, `openai-compatible`, `openrouter` and `xai`. Provider API keys, base URLs, headers and other options come from the managed server's `/config/providers` payload. Base URLs resolve like opencode's own runtime: provider options win over the catalogue URL and `${ENV}` placeholders are substituted.

Compared to the opencode CLI, a few things differ on purpose:

- only the provider facades are used; opencode-specific features such as MCP tools or browser handling are out of scope
- models flagged `deprecated`, models without usable context/output limits and models from unknown provider npm packages are not listed
- reasoning deltas stream as proposed `LanguageModelThinkingPart`s; on VS Code builds without that proposal enabled they degrade to nothing shown

The model `family` field flows from the opencode config into VS Code, which uses it to pick Copilot's tuned system prompts. When opencode leaves it unset, the provider id is used instead.

## How opencode sources are bundled

`scripts/paths.mjs` generates tsconfig path mappings and Bun.build aliases to compile and bundle the TypeScript sources directly from the opencode checkout. `effect` (the single runtime dependency in `package.json`) is installed locally by bun.

`scripts/build.mjs` also rewrites away the `import.meta?.env` expressions that ship inside effect's dist files: those only parse under bun, but the extension bundle runs as CommonJS inside the extension host's Node.

## Smoke tests

`bun run smoke` runs `smoke/entry.ts` directly under bun with no bundling step: a preload script swaps the `vscode` import for a stub and resolves the opencode/effect aliases at runtime. The suite spins up a real OpenAI-compatible SSE mock server and exercises the provider end to end: text streaming, reasoning parts with their done marker, tool call assembly, provider HTTP errors, cancellation and the token heuristic.

```sh
mise exec -- bun run smoke
```

## Integration tests

`bun run test` builds with Bun.build and then runs the compiled tests inside a real VS Code extension host via `@vscode/test-cli` (stable VS Code is downloaded into `.vscode-test/` on first run). It asserts the extension activates and registers its language model provider and the `opencodeModelsProvider.refresh` command.

```sh
mise exec -- bun run test
```

## License

MIT
