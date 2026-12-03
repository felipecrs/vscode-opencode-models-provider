import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

/** Value opencode substitutes for the real key when a provider is OAuth-configured. */
export const OAUTH_DUMMY_KEY = "opencode-oauth-dummy-key"

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token"
/** The facade appends `/responses` to this base, matching opencode's CODEX_API_ENDPOINT. */
const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"

export interface AuthEntry {
  type: string
  refresh?: string
  access?: string
  expires?: number
  accountId?: string
}

type TokenResponse = {
  id_token?: string
  access_token: string
  refresh_token: string
  expires_in?: number
}

export interface OAuthOverrides {
  apiKey: string
  baseURL: string
  headers: Record<string, string>
}

export interface OAuthOptions {
  authFilePath?: string
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  now?: () => number
  /** Overrides for tests; production hits the constants above. */
  tokenEndpoint?: string
  codexBaseUrl?: string
  /** Persists a refreshed entry; the extension delegates this to the opencode server's PUT /auth/openai. */
  persist?: (entry: AuthEntry) => Promise<void>
}

const parseJwtClaims = (token: string): Record<string, unknown> | undefined => {
  try {
    const parts = token.split(".")
    if (parts.length !== 3) return undefined
    return JSON.parse(Buffer.from(parts[1], "base64url").toString())
  } catch {
    return undefined
  }
}

interface JwtClaims {
  chatgpt_account_id?: string
  chatgpt_compute_residency?: string
  organizations?: { id?: string }[]
  "https://api.openai.com/auth"?: {
    chatgpt_account_id?: string
    chatgpt_compute_residency?: string
  }
}

type JwtTokens = { id_token?: string | null; access_token?: string | null }

const extractAccountIdFromClaims = (claims: JwtClaims | undefined): string | undefined =>
  claims?.chatgpt_account_id ||
  claims?.["https://api.openai.com/auth"]?.chatgpt_account_id ||
  claims?.organizations?.[0]?.id

const extractResidency = (claims: JwtClaims | undefined): string | undefined => {
  const residency =
    claims?.["https://api.openai.com/auth"]?.chatgpt_compute_residency ?? claims?.chatgpt_compute_residency
  return residency === undefined || residency === "" || residency === "no_constraint" ? undefined : residency
}

const extractAccountId = (tokens: TokenResponse): string | undefined => {
  for (const token of [tokens.id_token, tokens.access_token]) {
    if (token === undefined) continue
    const accountId = extractAccountIdFromClaims(parseJwtClaims(token) as JwtClaims | undefined)
    if (accountId !== undefined) return accountId
  }
  return undefined
}

const defaultAuthFilePath = (): string => {
  const dataHome = process.env.XDG_DATA_HOME
  const base = dataHome !== undefined && dataHome !== "" ? dataHome : path.join(os.homedir(), ".local/share")
  return path.join(base, "opencode", "auth.json")
}

class OAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OAuthError"
  }
}

const readAuthJson = async (options: OAuthOptions): Promise<Record<string, AuthEntry>> => {
  try {
    const raw = await fs.readFile(options.authFilePath ?? defaultAuthFilePath(), "utf8")
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, AuthEntry>) : {}
  } catch {
    return {}
  }
}

/** Single-flight refresh: concurrent requests share one token round-trip. */
let refreshPromise: Promise<OAuthOverrides> | undefined

/** Test seam: points resolution at mock endpoints and a temp auth file. */
let defaults: OAuthOptions = {}
export const setOAuthDefaults = (options: OAuthOptions): void => {
  defaults = options
}
export const clearOAuthDefaults = (): void => {
  defaults = {}
}

const toOverrides = (
  accessToken: string,
  accountId: string | undefined,
  codexBaseUrl = CODEX_BASE_URL,
): OAuthOverrides => {
  const headers: Record<string, string> = {}
  if (accountId !== undefined) headers["ChatGPT-Account-Id"] = accountId
  const residency = extractResidency(parseJwtClaims(accessToken) as JwtClaims | undefined)
  if (residency !== undefined) headers["x-openai-internal-codex-residency"] = residency
  return { apiKey: accessToken, baseURL: codexBaseUrl, headers }
}

const tokenFetch = async (refreshToken: string, options: OAuthOptions): Promise<TokenResponse> => {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
  })
  const doFetch = options.fetch ?? fetch
  const response = await doFetch(options.tokenEndpoint ?? TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  })
  const errorContext = `Token refresh failed: HTTP ${response.status}. Run \`opencode auth login\` to sign in again.`
  if (!response.ok) throw new OAuthError(errorContext)
  let tokens: unknown
  try {
    tokens = await response.json()
  } catch (error) {
    throw new OAuthError(`${errorContext}: ${String(error)}`)
  }
  if (tokens === null || typeof tokens !== "object" || !("access_token" in tokens)) {
    throw new OAuthError(errorContext)
  }
  return tokens as TokenResponse
}

export { OAuthError }

/**
 * Resolves live credentials for an OAuth-configured openai model: refreshes
 * the access token when missing or expired (matching opencode's semantics),
 * persists the refreshed entry through the configured sink, and returns
 * dispatch overrides. Never throws token values into error messages.
 */
export async function resolveOpenAiOAuth(options: OAuthOptions = {}): Promise<OAuthOverrides> {
  const resolved = { ...defaults, ...options }
  const authData = await readAuthJson(resolved)
  const entry = authData["openai"]
  if (entry?.type !== "oauth" || entry.refresh === undefined) {
    throw new OAuthError(
      "OpenAI is not signed in. Run `opencode auth login` in a terminal, then retry.",
    )
  }
  if (
    entry.access === undefined ||
    (entry.expires ?? 0) < (resolved.now?.() ?? Date.now())
  ) {
    if (refreshPromise === undefined) {
      const run = async (): Promise<OAuthOverrides> => {
        const tokens = await tokenFetch(entry.refresh as string, resolved)
        const now = resolved.now?.() ?? Date.now()
        const accountId = extractAccountId(tokens) ?? entry.accountId
        const expires = now + (tokens.expires_in ?? 3600) * 1000
        if (resolved.persist === undefined) {
          throw new OAuthError("Refreshed OpenAI credentials could not be saved: no persistence sink is configured.")
        }
        await resolved.persist({
          type: "oauth",
          refresh: tokens.refresh_token,
          access: tokens.access_token,
          expires,
          ...(accountId !== undefined && { accountId }),
        })
        return toOverrides(tokens.access_token, accountId, resolved.codexBaseUrl)
      }
      refreshPromise = run().finally(() => {
        refreshPromise = undefined
      })
    }
    return refreshPromise
  }
  return toOverrides(entry.access, entry.accountId, resolved.codexBaseUrl)
}