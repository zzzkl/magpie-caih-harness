// Pure JS helpers shared by both `caih-harness.agent.js` (Magpie's embedded
// moejs sandbox, which has no Node built-ins) and `lib/models.mjs` (Node/Bun).

export const GATEWAY_KEY_REF = "MAGPIE_GATEWAY_KEY"
export const DEFAULT_GATEWAY_KEY = "magpie-caih-harness"
export const DSH_HEADROOM = 65536
export const STREAM_IDLE_TIMEOUT_MS = 600000

export const DSH_ROUTES = [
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

const RESPONSES_FIRST_PROVIDERS = {
  openai: true,
  pipellm: true,
  copilot: true,
  azure: true,
  "azure-openai": true,
}

const CLAUDE_VERSION_RE = /claude-(?:opus|sonnet|haiku|fable)-(\d+)[.-](\d+)/i
const GLM_ADAPTIVE_RE = /glm-5\.[23](?:$|[-.:/\[])/i
const GEMINI_RE = /(?:^|\/)gemini-/i
const OPENAI_O_SERIES_RE = /^o\d/

function isClaudeModel(lowerId, tail) {
  return tail.startsWith("claude") || lowerId.includes("anthropic.claude")
}

function isOpenAIModel(tail) {
  return tail.startsWith("gpt-") || tail.startsWith("codex") || OPENAI_O_SERIES_RE.test(tail)
}

function isBedrockGPT(lowerId) {
  return lowerId.includes("openai.gpt-") && !lowerId.includes("gpt-oss")
}

function isResponsesFirst(provider, lowerId, tail, hasChat) {
  if (provider === "modelscope") return hasChat
  if (provider === "bedrock") return isBedrockGPT(lowerId)
  if (RESPONSES_FIRST_PROVIDERS[provider]) return isOpenAIModel(tail)
  return false
}

/**
 * Selects the DSH route key (`magpie`, `magpie-responses`, or `magpie-anthropic`)
 * using Magpie's `dsh` priority (`Provider.Native` + `dshRouteOf`):
 * 1. Explicit `model.apis` / `model.api` when supplied (`responses` > `anthropic` > `chat`).
 * 2. Official Responses-first vendors (`openai`, `pipellm`, `copilot`, `azure`, `bedrock` GPT, `modelscope`).
 * 3. Claude models on providers serving `/v1/messages` (`MessagesFirst`).
 * 4. Protocol fallback order: `/v1/chat/completions` -> `/v1/responses` -> `/v1/messages`.
 */
export function routeKeyForModel(model) {
  const apis = Array.isArray(model?.apis)
    ? model.apis.map((a) => String(a ?? "").trim().toLowerCase()).filter(Boolean)
    : typeof model?.api === "string" && model.api.trim()
      ? [model.api.trim().toLowerCase()]
      : null
  if (apis && apis.length > 0) {
    if (apis.includes("responses")) return "magpie-responses"
    if (apis.includes("anthropic")) return "magpie-anthropic"
    return "magpie"
  }

  const endpoints = Array.isArray(model?.native_endpoints)
    ? model.native_endpoints.map((e) => String(e ?? "").trim()).filter(Boolean)
    : []
  const hasChat = endpoints.includes("/v1/chat/completions")
  const hasResponses = endpoints.includes("/v1/responses")
  const hasMessages = endpoints.includes("/v1/messages")

  const id = String(model?.id ?? "").trim()
  const lowerId = id.toLowerCase()
  const firstSlash = lowerId.indexOf("/")
  const provider = firstSlash >= 0
    ? lowerId.slice(0, firstSlash)
    : String(model?.owned_by ?? "").trim().toLowerCase()
  const lastSlash = lowerId.lastIndexOf("/")
  const tail = lastSlash >= 0 ? lowerId.slice(lastSlash + 1) : lowerId

  if (hasResponses && isResponsesFirst(provider, lowerId, tail, hasChat)) {
    return "magpie-responses"
  }
  if (hasMessages && isClaudeModel(lowerId, tail)) {
    return "magpie-anthropic"
  }
  if (hasChat) return "magpie"
  if (hasResponses) return "magpie-responses"
  if (hasMessages) return "magpie-anthropic"
  return "magpie"
}

export function normalizeGatewayBaseUrl(raw) {
  if (!raw || typeof raw !== "string") return ""
  let s = raw.trim().replace(/\/+$/, "")
  if (!s) return ""
  if (s.endsWith("/v1")) s = s.slice(0, -3)
  if (!/^https?:\/\//i.test(s)) {
    if (s.startsWith(":")) s = `127.0.0.1${s}`
    s = s.replace(/^0\.0\.0\.0(?=:|$)/, "127.0.0.1").replace(/^\[::\](?=:|$)/, "127.0.0.1")
    s = `http://${s}`
  }
  return s.replace(/\/+$/, "")
}

export function routeBaseUrl(api, gatewayUrl) {
  const base = normalizeGatewayBaseUrl(gatewayUrl) || "http://127.0.0.1:3425"
  return api === "anthropic-messages" ? base : `${base}/v1`
}

/**
 * Maps a model's reasoning efforts to DSH's `reasoningEfforts` dict in canonical
 * escalation order (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
 * Returns `undefined` when no thinking level beyond `off` is offered.
 */
export function mapReasoningEfforts(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined

  const byLevel = {}
  for (const raw of efforts) {
    const wire = String(raw ?? "").trim()
    if (!wire) continue
    const canonical = EFFORT_ALIAS_TO_LEVEL[wire.toLowerCase()]
    if (!canonical) continue
    // Prefer an exact spelling over a vendor alias if both appear.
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

/**
 * Clamps maxTokens to preserve DSH compaction headroom (mirrors magpie's dshMaxTokens).
 */
export function clampDshMaxTokens(contextWindow, rawMaxTokens) {
  const maxOut = Number.isInteger(rawMaxTokens) && rawMaxTokens > 0 ? rawMaxTokens : 0
  if (!maxOut) return undefined
  const ctx = Number.isInteger(contextWindow) && contextWindow > 0 ? contextWindow : 0
  if (!ctx) return maxOut
  const room = Math.max(Math.floor(ctx / 4), Math.floor(ctx / 2) - DSH_HEADROOM)
  return Math.min(maxOut, Math.max(1, room))
}

export function needsAdaptiveThinking(modelId) {
  const id = String(modelId ?? "")
  const claude = CLAUDE_VERSION_RE.exec(id)
  if (claude) {
    const major = Number(claude[1])
    const minor = Number(claude[2])
    if (major > 4 || (major === 4 && minor >= 6)) return true
  }
  return GLM_ADAPTIVE_RE.test(id) || GEMINI_RE.test(id)
}

export function buildCompat(api, modelId) {
  if (api === "openai-responses") {
    return { supportsStrictMode: true }
  }
  if (api === "anthropic-messages" && needsAdaptiveThinking(modelId)) {
    return { forceAdaptiveThinking: true }
  }
  return undefined
}
