import { defineConfig } from "@vscode/test-cli"

// Point VSCODE_TEST_EXECUTABLE at an installed VS Code to skip the download.
const installation = process.env.VSCODE_TEST_EXECUTABLE
  ? { useInstallation: { fromPath: process.env.VSCODE_TEST_EXECUTABLE } }
  : { version: "stable" }

export default defineConfig([
  {
    label: "integration",
    ...installation,
    files: ["out/*.test.js"],
    mocha: { timeout: 60_000 },
  },
  {
    // Sends real requests through your own opencode setup: see `.env.live.example`.
    label: "live",
    ...installation,
    files: ["out/live/*.test.js"],
    mocha: { ui: "tdd", timeout: 700_000 },
  },
])
