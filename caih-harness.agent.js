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

const GATEWAY_KEY_REF = "MAGPIE_GATEWAY_KEY"
const DSH_HEADROOM = 65536
const STREAM_IDLE_TIMEOUT_MS = 600000

const DSH_ROUTES = [
  { key: "magpie", api: "openai-completions", displayName: "Magpie" },
  { key: "magpie-responses", api: "openai-responses", displayName: "Magpie · Responses" },
  { key: "magpie-anthropic", api: "anthropic-messages", displayName: "Magpie · Anthropic" },
]

const DSH_THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

const EFFORT_ALIAS_TO_LEVEL = {
  none: "off",
  off: "off",
  minimal: "minimal",
  min: "minimal",
  light: "low",
  low: "low",
  medium: "medium",
  med: "medium",
  high: "high",
  xhigh: "xhigh",
  extra_high: "xhigh",
  "extra-high": "xhigh",
  max: "max",
}

const CLAUDE_VERSION_RE = /claude-(?:opus|sonnet|haiku|fable)-(\d+)[.-](\d+)/i
const GLM_ADAPTIVE_RE = /glm-5\.[23](?:$|[-.:/\[])/i
const GEMINI_RE = /(?:^|\/)gemini-/i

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

function normalizeGatewayUrl(raw) {
  if (!raw || typeof raw !== "string") return "http://127.0.0.1:3425"
  let s = raw.trim().replace(/\/+$/, "")
  if (s.endsWith("/v1")) s = s.slice(0, -3)
  return s || "http://127.0.0.1:3425"
}

function routeKeyForModel(model) {
  const endpoints = Array.isArray(model?.native_endpoints)
    ? model.native_endpoints.map((e) => String(e).trim())
    : []
  const hasResponses = endpoints.includes("/v1/responses")
  const hasMessages = endpoints.includes("/v1/messages")
  if (hasResponses && !hasMessages) return "magpie-responses"
  if (hasMessages) return "magpie-anthropic"
  if (hasResponses) return "magpie-responses"
  return "magpie"
}

function mapReasoningEfforts(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const byLevel = {}
  for (const raw of efforts) {
    const wire = String(raw ?? "").trim()
    if (!wire) continue
    const canonical = EFFORT_ALIAS_TO_LEVEL[wire.toLowerCase()]
    if (!canonical) continue
    if (!byLevel[canonical] || wire.toLowerCase() === canonical || (canonical === "off" && wire.toLowerCase() === "none")) {
      byLevel[canonical] = wire
    }
  }
  const out = {}
  let nonOff = 0
  for (const level of DSH_THINKING_ORDER) {
    if (!byLevel[level]) continue
    out[level] = byLevel[level]
    if (level !== "off") nonOff++
  }
  return nonOff > 0 ? out : undefined
}

function clampDshMaxTokens(contextWindow, rawMax) {
  const maxOut = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : 0
  if (!maxOut) return undefined
  const ctx = Number.isInteger(contextWindow) && contextWindow > 0 ? contextWindow : 0
  if (!ctx) return maxOut
  const room = Math.max(Math.floor(ctx / 4), Math.floor(ctx / 2) - DSH_HEADROOM)
  return Math.min(maxOut, Math.max(1, room))
}

function needsAdaptiveThinking(modelId) {
  const id = String(modelId ?? "")
  const claude = CLAUDE_VERSION_RE.exec(id)
  if (claude) {
    const major = Number(claude[1])
    const minor = Number(claude[2])
    if (major > 4 || (major === 4 && minor >= 6)) return true
  }
  return GLM_ADAPTIVE_RE.test(id) || GEMINI_RE.test(id)
}

function mapModel(model, api) {
  const id = String(model?.id ?? "").trim()
  if (!id) return null
  const name = String(model?.name || id).trim()
  const contextWindow = Number.isInteger(model?.context) && model.context > 0 ? model.context : undefined
  const maxTokens = clampDshMaxTokens(contextWindow, model?.output)
  const input = model?.images ? ["text", "image"] : ["text"]
  const reasoningEfforts = mapReasoningEfforts(model?.efforts)

  const entry = { id, name }
  if (contextWindow) entry.contextWindow = contextWindow
  if (maxTokens) entry.maxTokens = maxTokens
  entry.input = input
  if (reasoningEfforts) entry.reasoningEfforts = reasoningEfforts

  if (api === "openai-responses") {
    entry.compat = { supportsStrictMode: true }
  } else if (api === "anthropic-messages" && needsAdaptiveThinking(id)) {
    entry.compat = { forceAdaptiveThinking: true }
  }
  return entry
}

export function connect({ gateway, models }) {
  const gatewayUrl = normalizeGatewayUrl(gateway?.url || gateway?.v1)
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
      baseURL: route.api === "anthropic-messages" ? gatewayUrl : `${gatewayUrl}/v1`,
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
