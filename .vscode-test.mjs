import { defineConfig } from "@vscode/test-cli"

export default defineConfig({
  label: "integration",
  version: "stable",
  files: ["out/*.test.js"],
  mocha: { timeout: 60_000 },
})