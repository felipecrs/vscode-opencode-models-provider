import http from "node:http"
import type { AddressInfo } from "node:net"
import * as vscode from "vscode"
import type { OpenCodeModelInfo, OpenCodeModelRef } from "../src/discovery"

export const message = (text: string, role = vscode.LanguageModelChatMessageRole.User) =>
  ({ role, content: [new vscode.LanguageModelTextPart(text)], name: undefined }) as vscode.LanguageModelChatRequestMessage

export const ref = (patch: Partial<OpenCodeModelRef> = {}): OpenCodeModelRef => ({
  providerID: "p",
  modelID: "m",
  npm: "@ai-sdk/openai-compatible",
  apiURL: "http://127.0.0.1:1/v1",
  apiKey: "k",
  headers: {},
  context: 256_000,
  output: 32_768,
  modelOptions: {},
  providerOptions: {},
  variants: {},
  hookModel: { api: { npm: patch.npm ?? "@ai-sdk/openai-compatible" } },
  ...patch,
})

export const info = (opencode: OpenCodeModelRef): OpenCodeModelInfo =>
  ({
    id: "p/m",
    name: "m",
    family: "p",
    version: "1",
    maxInputTokens: 1,
    maxOutputTokens: 1,
    capabilities: {},
    opencode,
  }) as unknown as OpenCodeModelInfo

export async function serve(json: unknown): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(json))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() }
}
