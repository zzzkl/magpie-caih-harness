// Magpie Agent Plugin for Caih Harness (DeepSeek Harness 0.2+ fork).
//
// Runs inside Magpie's embedded JS engine (moejs) with no Node/FS APIs.
// Registers "Caih Harness" directly in Magpie's Agents page (connect-only toggle
// + per-agent model picker + Library instructions/skills) and writes the mapped
// DSH `llm-pi-ai` routes to `~/.caih-harness/.magpie-agent.json`.
//
// The companion Bun host module (`index.mjs`) watches that JSON file and applies
// it atomically to `~/.caih-harness/profiles/<name>/cordis.patch.yml` (a top-level
// YAML sequence that Magpie's mapping-only YAML editor cannot edit directly) and
// `~/.caih-harness/.credentials.yaml` (mode 0600), preserving `# >>> corp-sync`
// blocks, company providers (`tokenhub`), and corporate credentials (`CORP_JWT`,
// `MCP_JWT_*`).

import {
  buildCompat,
  clampDshMaxTokens,
  DSH_ROUTES,
  GATEWAY_KEY_REF,
  mapReasoningEfforts,
  normalizeGatewayBaseUrl,
  routeBaseUrl,
  routeKeyForModel,
  STREAM_IDLE_TIMEOUT_MS,
} from "./lib/routing.mjs"

export const agent = {
  id: "caih-harness",
  name: "Caih Harness",
  dir: "~/.caih-harness",
  config: "~/.caih-harness/.magpie-agent.json",
  format: "json",
  ua: ["caih-harness", "deepseek-harness"],
  notice: "New Caih Harness sessions pick up the synced models and thinking levels automatically.",
  library: {
    instructions: "~/.caih-harness/AGENTS.md",
    skills: "~/.caih-harness/skills",
  },
}

function mapModel(model, api) {
  const id = String(model?.id ?? "").trim()
  if (!id) return null
  const name = String(model?.name || id).trim()
  const contextWindow = Number.isInteger(model?.context) && model.context > 0 ? model.context : undefined
  const maxTokens = clampDshMaxTokens(contextWindow, model?.output)
  const input = model?.images ? ["text", "image"] : ["text"]
  const reasoningEfforts = mapReasoningEfforts(model?.efforts)
  const compat = buildCompat(api, id)

  const entry = { id, name }
  if (contextWindow) entry.contextWindow = contextWindow
  if (maxTokens) entry.maxTokens = maxTokens
  entry.input = input
  if (reasoningEfforts) entry.reasoningEfforts = reasoningEfforts
  if (compat) entry.compat = compat
  return entry
}

export function connect({ gateway, models }) {
  const gatewayUrl = normalizeGatewayBaseUrl(gateway?.url || gateway?.v1) || "http://127.0.0.1:3425"
  const byRoute = { magpie: [], "magpie-responses": [], "magpie-anthropic": [] }
  const modelToRoute = {}

  for (const m of models || []) {
    if (!m || !m.id) continue
    const routeKey = routeKeyForModel(m)
    const routeDef = DSH_ROUTES.find((r) => r.key === routeKey)
    const entry = mapModel(m, routeDef.api)
    if (!entry) continue
    byRoute[routeKey].push(entry)
    modelToRoute[entry.id] = routeKey
  }

  const providers = {}
  for (const route of DSH_ROUTES) {
    const list = byRoute[route.key]
    if (!list.length) continue
    providers[route.key] = {
      displayName: route.displayName,
      apiKeyEnv: GATEWAY_KEY_REF,
      api: route.api,
      baseURL: routeBaseUrl(route.api, gatewayUrl),
      models: list,
      streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    }
  }

  return {
    connected: true,
    apiKey: String(gateway?.key || "magpie-caih-harness"),
    gatewayUrl,
    providers,
    modelToRoute,
  }
}
