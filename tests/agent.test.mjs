import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { agent, connect } from "../caih-harness.agent.js"
import magpieCaihHarnessBridge, { _internal } from "../index.mjs"
import { AGENT_STATE_FILE, reconcileAgentState } from "../lib/sync.mjs"
import { parseYaml } from "../lib/yaml.mjs"

const SAMPLE_CORDIS = `# >>> corp-sync managed — do not edit between markers
- id: mcp-manager
  config:
    servers:
      srv1:
        url: 'https://mcp.example.com/mcp/srv1'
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
        models:
          - id: deepseek/deepseek-v4-1-flash
            name: deepseek/deepseek-v4-1-flash
    hiddenCatalogProviders:
      - deepseek
`

test("caih-harness.agent.js exports valid connect-only Magpie agent metadata and routes", () => {
  assert.equal(agent.id, "caih-harness")
  assert.equal(agent.name, "Caih Harness")
  assert.equal(agent.format, "json")
  assert.equal(agent.model, undefined)
  assert.equal(agent.library.instructions, "~/.caih-harness/AGENTS.md")
  assert.equal(agent.library.skills, "~/.caih-harness/skills")

  const out = connect({
    gateway: { url: "http://127.0.0.1:3425", v1: "http://127.0.0.1:3425/v1", key: "magpie-caih-harness" },
    models: [
      {
        id: "workbuddy/deepseek-v4.1-flash",
        name: "DeepSeek-V4.1-Flash · WorkBuddy",
        context: 1000000,
        output: 128000,
        images: true,
        efforts: ["none", "low", "high", "max"],
        native_endpoints: ["/v1/chat/completions"],
      },
      {
        id: "new-caih-token/deepseek/deepseek-v4-1-flash",
        name: "DeepSeek V4.1 Flash · new-caih-token",
        context: 1000000,
        output: 384000,
        images: true,
        efforts: ["low", "high", "max"],
        native_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
      },
      {
        id: "codex/gpt-6.2-sol",
        name: "GPT-6.2-Sol · ChatGPT",
        context: 500000,
        output: 128000,
        images: true,
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        native_endpoints: ["/v1/responses"],
      },
      {
        id: "relay/anthropic/claude-opus-5-5",
        name: "Claude Opus 5.5 · Relay",
        context: 1000000,
        output: 128000,
        images: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        native_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
      },
    ],
  })

  assert.equal(out.connected, true)
  assert.equal(out.apiKey, "magpie-caih-harness")
  assert.deepEqual(Object.keys(out.providers), ["magpie", "magpie-responses", "magpie-anthropic"])
  assert.deepEqual(
    out.providers.magpie.models.map((m) => m.id),
    ["workbuddy/deepseek-v4.1-flash", "new-caih-token/deepseek/deepseek-v4-1-flash"],
  )
  assert.equal(out.modelToRoute["new-caih-token/deepseek/deepseek-v4-1-flash"], "magpie")
  assert.equal(out.modelToRoute["relay/anthropic/claude-opus-5-5"], "magpie-anthropic")
  assert.deepEqual(out.providers.magpie.models[0].reasoningEfforts, {
    off: "none",
    low: "low",
    high: "high",
    max: "max",
  })
  assert.deepEqual(out.providers["magpie-responses"].models[0].compat, { supportsStrictMode: true })
  assert.deepEqual(out.providers["magpie-anthropic"].models[0].compat, { forceAdaptiveThinking: true })
})

test("reconcileAgentState mirrors Agents page Connect and Disconnect into cordis.patch.yml and .credentials.yaml", () => {
  const root = mkdtempSync(join(tmpdir(), "magpie-caih-agent-"))
  const desktopDir = join(root, "profiles", "desktop")
  mkdirSync(desktopDir, { recursive: true })
  const patchPath = join(desktopDir, "cordis.patch.yml")
  const credsPath = join(root, ".credentials.yaml")
  const statePath = join(root, AGENT_STATE_FILE)

  writeFileSync(patchPath, SAMPLE_CORDIS, "utf8")
  writeFileSync(credsPath, "version: 1\nrefs:\n  CORP_JWT: corp-secret\n", { encoding: "utf8", mode: 0o600 })

  try {
    const tracker = { wasConnected: false }
    // Idle when agent has never been connected
    const idle = reconcileAgentState({ caihHome: root }, tracker)
    assert.equal(idle.action, "idle")
    assert.equal(idle.changed, false)

    // Magpie Agents page connects Caih Harness by writing `.magpie-agent.json`
    const payload = connect({
      gateway: { url: "http://127.0.0.1:3425", v1: "http://127.0.0.1:3425/v1", key: "magpie-caih-harness" },
      models: [
        {
          id: "codex/gpt-6.2-sol",
          name: "GPT-6.2-Sol · ChatGPT",
          context: 500000,
          output: 128000,
          images: true,
          efforts: ["low", "medium", "high"],
          native_endpoints: ["/v1/responses"],
        },
      ],
    })
    writeFileSync(statePath, JSON.stringify(payload, null, 2), "utf8")

    const onRes = reconcileAgentState({ caihHome: root }, tracker)
    assert.equal(onRes.action, "connect")
    assert.equal(onRes.changed, true)
    assert.equal(onRes.modelCount, 1)

    const rawPatch = readFileSync(patchPath, "utf8")
    assert.ok(rawPatch.includes("# >>> corp-sync managed"))
    const parsed = parseYaml(rawPatch)
    const pi = parsed.find((x) => x.id === "llm-pi-ai")
    assert.ok(pi.config.providers.tokenhub)
    assert.equal(pi.config.providers["magpie-responses"].models[0].id, "codex/gpt-6.2-sol")
    assert.deepEqual(pi.config.providers["magpie-responses"].models[0].reasoningEfforts, {
      low: "low",
      medium: "medium",
      high: "high",
    })

    const creds = parseYaml(readFileSync(credsPath, "utf8"))
    assert.equal(creds.refs.CORP_JWT, "corp-secret")
    assert.equal(creds.refs.MAGPIE_GATEWAY_KEY, "magpie-caih-harness")
    assert.equal(statSync(credsPath).mode & 0o777, 0o600)

    // Magpie Agents page disconnects Caih Harness (deletes written keys -> `{}`)
    writeFileSync(statePath, "{}\n", "utf8")
    const offRes = reconcileAgentState({ caihHome: root }, tracker)
    assert.equal(offRes.action, "disconnect")
    assert.equal(offRes.changed, true)

    const afterPatch = parseYaml(readFileSync(patchPath, "utf8"))
    const piAfter = afterPatch.find((x) => x.id === "llm-pi-ai")
    assert.ok(piAfter.config.providers.tokenhub)
    assert.equal(piAfter.config.providers["magpie-responses"], undefined)

    const afterCreds = parseYaml(readFileSync(credsPath, "utf8"))
    assert.equal(afterCreds.refs.CORP_JWT, "corp-secret")
    assert.equal(afterCreds.refs.MAGPIE_GATEWAY_KEY, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("companion bridge exports no tools and no provider hooks", async () => {
  const root = mkdtempSync(join(tmpdir(), "magpie-caih-bridge-"))
  try {
    const hooks = await magpieCaihHarnessBridge({}, { caihHome: root })
    assert.deepEqual(hooks, {})
  } finally {
    _internal.stopActiveRuntime()
    rmSync(root, { recursive: true, force: true })
  }
})
