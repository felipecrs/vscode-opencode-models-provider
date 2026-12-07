import * as fs from "node:fs"
import * as path from "node:path"

/**
 * Settings of the live suite: an optional `.env.live` file at the repository
 * root (see `.env.live.example`), overridden by the process environment.
 * Nothing about a particular model or gateway is hardcoded here.
 */
const fromFile = (): Record<string, string> => {
  const file = path.resolve(__dirname, "../../.env.live")
  if (!fs.existsSync(file)) return {}
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line))
      .filter((match): match is RegExpExecArray => match !== null && !match[0].trimStart().startsWith("#"))
      .map((match) => [match[1], match[2].replace(/^(['"])(.*)\1$/, "$2")]),
  )
}

const values = { ...fromFile(), ...process.env }

const number = (name: string, fallback: number): number => {
  const parsed = Number(values[name])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export const live = {
  /** The suite only runs when explicitly enabled: it sends real requests. */
  enabled: values.OPENCODE_LIVE === "1",
  /** Substring of the VS Code model id or name; the first listed model when empty. */
  model: values.OPENCODE_LIVE_MODEL ?? "",
  /** Effort preset for the reasoning test; the strongest one the model offers when empty. */
  effort: values.OPENCODE_LIVE_EFFORT ?? "",
  /** Repetitions of the long reasoning request, to hunt for intermittent failures. */
  repeat: number("OPENCODE_LIVE_REPEAT", 1),
  /** Size of the shared prompt prefix of the cache test, in rough tokens. */
  cachePrefixTokens: number("OPENCODE_LIVE_CACHE_PREFIX_TOKENS", 4_000),
  /** Per-request timeout of the long reasoning test. */
  reasoningTimeoutMs: number("OPENCODE_LIVE_REASONING_TIMEOUT_MS", 600_000),
}
