import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  disconnectCaihHarness,
  syncCaihHarness,
} from "../lib/sync.mjs"
import { parseYaml } from "../lib/yaml.mjs"

const SAMPLE_CORDIS = `# Your patch layer for this dsh profile
# >>> corp-sync managed — do not edit between markers
- id: mcp-manager
  config:
    servers:
      srv1:
        transport: streamable-http
        url: 'https://mcp.example.com/mcp/srv1'
        headers:
          Authorization: 'Bearer \${credential:MCP_JWT_srv1}'
# <<< corp-sync managed
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      tokenhub:
        displayName: Company TokenHub
        apiKeyEnv: TOKENHUB_API_KEY
        api: anthropic-messages
        baseURL: https://api.example.com
        advertiseWithoutCredential: true
        models:
          - id: deepseek/deepseek-v4-1-flash
            name: deepseek/deepseek-v4-1-flash
      magpie:
        displayName: magpie
        apiKeyEnv: MAGPIE_API_KEY
        api: openai-responses
        baseURL: http://127.0.0.1:3425/v1
        models:
          - id: relay/anthropic/claude-opus-5-5
            name: Claude Opus 5.5 · Relay
    hiddenCatalogProviders:
      - deepseek
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: magpie
    model: relay/anthropic/claude-opus-5-5
    selectedBy: user
`

const SAMPLE_CREDS = `version: 1
records: {}
refs:
  CORP_JWT: corp-secret-token
  MCP_JWT_srv1: mcp-secret-token
`

const SAMPLE_MODELS = [
  {
    id: "workbuddy/deepseek-v4.1-flash",
    magpie_label: "DeepSeek-V4.1-Flash · WorkBuddy",
    native_endpoints: ["/v1/chat/completions"],
    context_window: 1000000,
    max_output_tokens: 128000,
    modalities: { input: ["text", "image"] },
    reasoning_levels: ["none", "low", "high", "max"],
  },
  {
    id: "codex/gpt-6.2-sol",
    magpie_label: "GPT-6.2-Sol · ChatGPT",
    native_endpoints: ["/v1/responses"],
    context_window: 500000,
    max_output_tokens: 128000,
    modalities: { input: ["text", "image"] },
    reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "relay/bigmodel/glm-5.4",
    magpie_label: "GLM 5.4 · Relay",
    native_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
    context_window: 1000000,
    max_output_tokens: 131072,
    modalities: { input: ["text", "image"] },
    reasoning_levels: ["low", "high", "max"],
  },
  {
    id: "relay/anthropic/claude-opus-5-5",
    magpie_label: "Claude Opus 5.5 · Relay",
    native_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
    context_window: 1000000,
    max_output_tokens: 128000,
    modalities: { input: ["text", "image"] },
    reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
  },
]

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "magpie-caih-harness-"))
  const desktopDir = join(root, "profiles", "desktop")
  mkdirSync(desktopDir, { recursive: true })
  writeFileSync(join(desktopDir, "cordis.patch.yml"), SAMPLE_CORDIS, "utf8")
  writeFileSync(join(root, ".credentials.yaml"), SAMPLE_CREDS, { encoding: "utf8", mode: 0o600 })
  return root
}

test("syncCaihHarness preserves corp-sync, tokenhub, and corporate creds while adding thinking levels", async () => {
  const root = makeFixture()
  try {
    const res = await syncCaihHarness({
      caihHome: root,
      gatewayUrl: "http://127.0.0.1:3425",
      models: SAMPLE_MODELS,
    })

    assert.equal(res.ok, true)
    assert.equal(res.changed, true)
    assert.equal(res.modelCount, 4)

    const patchPath = join(root, "profiles", "desktop", "cordis.patch.yml")
    const rawPatch = readFileSync(patchPath, "utf8")

    // Corp-sync markers & MCP block stay verbatim
    assert.ok(rawPatch.includes("# >>> corp-sync managed — do not edit between markers"))
    assert.ok(rawPatch.includes("# <<< corp-sync managed"))
    assert.ok(rawPatch.includes("Authorization: 'Bearer ${credential:MCP_JWT_srv1}'"))
    // YAML 1.1 safety: "off" is quoted, input uses flow array
    assert.ok(rawPatch.includes('"off": none'))
    assert.ok(rawPatch.includes("input: [text, image]"))

    const parsedPatch = parseYaml(rawPatch)
    const piRow = parsedPatch.find((x) => x.id === "llm-pi-ai")
    assert.ok(piRow.config.providers.tokenhub, "tokenhub provider must be preserved")
    assert.deepEqual(piRow.config.hiddenCatalogProviders, ["deepseek"])
    assert.equal(piRow.config.providers.magpie.api, "openai-completions")
    assert.deepEqual(
      piRow.config.providers.magpie.models.map((m) => m.id),
      ["workbuddy/deepseek-v4.1-flash", "relay/bigmodel/glm-5.4"],
    )
    assert.equal(piRow.config.providers["magpie-responses"].api, "openai-responses")
    assert.equal(piRow.config.providers["magpie-anthropic"].api, "anthropic-messages")
    assert.deepEqual(
      piRow.config.providers["magpie-anthropic"].models.map((m) => m.id),
      ["relay/anthropic/claude-opus-5-5"],
    )
    assert.deepEqual(piRow.config.providers.magpie.models[0].reasoningEfforts, {
      off: "none",
      low: "low",
      high: "high",
      max: "max",
    })

    // Default model provider updated to match the model's new route
    const defRow = parsedPatch.find((x) => x.id === "agent-default-model")
    assert.equal(defRow.config.provider, "magpie-anthropic")
    assert.equal(defRow.config.model, "relay/anthropic/claude-opus-5-5")

    // Credentials file updated with 0600 mode and corporate refs preserved
    const credsPath = join(root, ".credentials.yaml")
    const creds = parseYaml(readFileSync(credsPath, "utf8"))
    assert.equal(creds.refs.CORP_JWT, "corp-secret-token")
    assert.equal(creds.refs.MCP_JWT_srv1, "mcp-secret-token")
    assert.equal(creds.refs.MAGPIE_GATEWAY_KEY, "magpie-caih-harness")
    assert.equal(statSync(credsPath).mode & 0o777, 0o600)

    // Second sync is idempotent (no rewrite)
    const res2 = await syncCaihHarness({
      caihHome: root,
      gatewayUrl: "http://127.0.0.1:3425",
      models: SAMPLE_MODELS,
    })
    assert.equal(res2.changed, false)

    // Disconnect removes only Magpie routes and gateway key
    const disc = disconnectCaihHarness({ caihHome: root })
    assert.equal(disc.changed, true)

    const afterPatch = parseYaml(readFileSync(patchPath, "utf8"))
    const piAfter = afterPatch.find((x) => x.id === "llm-pi-ai")
    assert.ok(piAfter.config.providers.tokenhub, "tokenhub must survive disconnect")
    assert.equal(piAfter.config.providers.magpie, undefined)
    assert.equal(piAfter.config.providers["magpie-responses"], undefined)
    assert.equal(piAfter.config.providers["magpie-anthropic"], undefined)

    const afterCreds = parseYaml(readFileSync(credsPath, "utf8"))
    assert.equal(afterCreds.refs.CORP_JWT, "corp-secret-token")
    assert.equal(afterCreds.refs.MAGPIE_GATEWAY_KEY, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
