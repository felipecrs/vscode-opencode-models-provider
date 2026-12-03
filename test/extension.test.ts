import assert from "node:assert/strict"
import * as vscode from "vscode"

const EXTENSION_ID = "local.opencode-models-provider"

suite("opencode models", () => {
  test("activates and registers its contributions", async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID)
    assert.ok(extension !== undefined, `extension ${EXTENSION_ID} is not installed`)
    await extension.activate()
    assert.strictEqual(extension.isActive, true)

    const commands = await vscode.commands.getCommands(true)
    assert.ok(commands.includes("opencodeModelsProvider.refresh"), "opencodeModelsProvider.refresh command not registered")
    assert.ok(
      commands.includes("opencodeModelsProvider.restartServer"),
      "opencodeModelsProvider.restartServer command not registered",
    )

    const contribution = (extension.packageJSON.contributes.languageModelChatProviders ?? [])[0]
    assert.strictEqual(contribution?.vendor, "opencode-models-provider")
  })

  test("spawns its managed server and lists models", async function () {
    this.timeout(60_000)

    const extension = vscode.extensions.getExtension(EXTENSION_ID)
    assert.ok(extension !== undefined)
    await extension.activate()

    // The extension polls on activation; wait for at least one supported
    // model from the managed opencode server, signalling the whole
    // spawn + /config/providers + registration chain worked.
    const deadline = Date.now() + 45_000
    for (;;) {
      const models = await vscode.lm.selectChatModels({ vendor: "opencode-models-provider" })
      if (models.length > 0) return
      if (Date.now() > deadline) {
        assert.fail("no opencode models were registered within 45s")
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  })
})