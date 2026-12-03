import * as vscode from "vscode"
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import type { ServerConfig } from "./discovery"

const LISTENING = /opencode server listening on (http:\/\/\S+)/
const START_TIMEOUT_MS = 30_000

/**
 * Owns the lifecycle of a private `opencode serve` child process: binds to
 * 127.0.0.1, picks the port opencode reports, is secured with a generated
 * HTTP Basic password, and dies with the extension host.
 */
export class ManagedServer implements vscode.Disposable {
  private child?: ChildProcess
  private config?: ServerConfig
  private starting?: Promise<ServerConfig>
  private disposed = false

  /** Resolves a live server config, (re)spawning the child when needed. */
  async ensure(): Promise<ServerConfig> {
    if (this.disposed) throw new Error("opencode server manager already disposed")
    if (this.child !== undefined && this.child.exitCode === null && this.config !== undefined) {
      return this.config
    }
    this.starting ??= this.spawn().finally(() => (this.starting = undefined))
    return this.starting
  }

  /** Kills the current child so the next `ensure()` respawns a fresh one. */
  restart(): void {
    this.child?.kill()
    this.child = undefined
    this.config = undefined
  }

  private spawn(): Promise<ServerConfig> {
    // A fresh password per run keeps the key-returning /config/providers
    // endpoint closed to other local processes.
    const password = randomBytes(16).toString("hex")
    return new Promise<ServerConfig>((resolve, reject) => {
      const child = spawn("opencode", ["serve", "--port", "0", "--hostname", "127.0.0.1", "--no-mdns"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
      })

      let stdout = ""
      let stderr = ""
      let settled = false
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.kill()
        reject(error)
      }

      const timer = setTimeout(
        () => fail(new Error(`opencode server did not report its address within ${START_TIMEOUT_MS / 1000}s`)),
        START_TIMEOUT_MS,
      )

      // VS Code usually disposes us on shutdown, but a process.exit() in the
      // host (e.g. the test runner) skips that; kill the child either way.
      const onHostExit = (): void => {
        child.kill()
      }
      process.on("exit", onHostExit)
      child.once("exit", () => process.off("exit", onHostExit))

      child.once("error", (error) => fail(new Error(`failed to start opencode: is the CLI on PATH? (${error.message})`)))
      child.once("exit", (code) => fail(new Error(`opencode server exited early (code ${code ?? "?"})`)))
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk}`.slice(-2000)
      })
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk
        const match = LISTENING.exec(stdout)
        if (match === null) return
        settled = true
        clearTimeout(timer)
        this.child = child
        this.config = { url: match[1], password }
        resolve(this.config)
      })

      void stderr
    })
  }

  dispose(): void {
    this.disposed = true
    this.child?.kill()
    this.child = undefined
    this.config = undefined
  }
}