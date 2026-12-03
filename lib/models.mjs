import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const GATEWAY_KEY_REF = "MAGPIE_GATEWAY_KEY"
export const DEFAULT_GATEWAY_KEY = "magpie-caih-harness"
export const DSH_HEADROOM = 65536
export const STREAM_IDLE_TIMEOUT_MS = 600000

export const DSH_ROUTES = [
  { key: "magpie", api: "openai-completions", displayName: "Magpie" },
  { key: "magpie-responses", api: "openai-responses", displayName: "Magpie · Responses" },
  { key: "magpie-anthropic", api: "anthropic-messages", displayName: "Magpie · Anthropic" },
]

export const DSH_ROUTE_KEYS = new Set(DSH_ROUTES.map((r) => r.key))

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

export function normalizeGatewayUrl(raw) {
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

export function resolveMagpieConfigDir(env = process.env) {
  if (env.MAGPIE_CONFIG_DIR) return env.MAGPIE_CONFIG_DIR
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "magpie")
  return join(homedir(), ".config", "magpie")
}

export function resolveGatewayUrl(options = {}, env = process.env) {
  const fromOption = normalizeGatewayUrl(options.gatewayUrl)
  if (fromOption) return fromOption

  const configDir = options.magpieConfigDir || resolveMagpieConfigDir(env)
  try {
    const raw = readFileSync(join(configDir, "gateway.json"), "utf8")
    const info = JSON.parse(raw)
    const fromFile = normalizeGatewayUrl(info?.addr || info?.url)
    if (fromFile) return fromFile
  } catch {
    // gateway.json not present yet; fall through to env/default
  }

  const fromEnv = normalizeGatewayUrl(env.MAGPIE_ADDR)
  if (fromEnv) return fromEnv

  return "http://127.0.0.1:3425"
}

export function routeBaseUrl(api, gatewayUrl) {
  const base = normalizeGatewayUrl(gatewayUrl) || "http://127.0.0.1:3425"
  return api === "anthropic-messages" ? base : `${base}/v1`
}

export function routeKeyForModel(model) {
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

export function extractEfforts(model) {
  if (Array.isArray(model?.reasoning_levels) && model.reasoning_levels.length > 0) {
    return model.reasoning_levels.map((v) => String(v).trim()).filter(Boolean)
  }
  if (Array.isArray(model?.supported_reasoning_levels) && model.supported_reasoning_levels.length > 0) {
    return model.supported_reasoning_levels
      .map((item) => (typeof item === "string" ? item : item?.effort))
      .map((v) => (v == null ? "" : String(v).trim()))
      .filter(Boolean)
  }
  return []
}

/**
 * Maps a model's reasoning efforts to DSH's `reasoningEfforts` dict in canonical
 * escalation order (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
 * Returns `undefined` when no thinking level beyond `off` is offered.
 */
export function mapReasoningEfforts(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined

  const byLevel = new Map()
  for (const raw of efforts) {
    const wire = String(raw ?? "").trim()
    if (!wire) continue
    const canonical = EFFORT_ALIAS_TO_LEVEL[wire.toLowerCase()]
    if (!canonical) continue
    // Prefer an exact spelling over a vendor alias if both appear.
    if (!byLevel.has(canonical) || wire.toLowerCase() === canonical || (canonical === "off" && wire.toLowerCase() === "none")) {
      byLevel.set(canonical, wire)
    }
  }

  const out = {}
  let nonOffCount = 0
  for (const level of DSH_THINKING_ORDER) {
    if (!byLevel.has(level)) continue
    out[level] = byLevel.get(level)
    if (level !== "off") nonOffCount++
  }

  return nonOffCount > 0 ? out : undefined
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
  if (GLM_ADAPTIVE_RE.test(id)) return true
  if (GEMINI_RE.test(id)) return true
  return false
}

function positiveInt(...candidates) {
  for (const v of candidates) {
    if (typeof v === "number" && Number.isInteger(v) && v > 0) return v
  }
  return undefined
}

export function extractInputModalities(model) {
  const raw = model?.modalities?.input
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const filtered = raw
    .map((m) => String(m).trim().toLowerCase())
    .filter((m) => m === "text" || m === "image")
  const unique = [...new Set(filtered)]
  return unique.length > 0 ? unique : undefined
}

export function mapModelEntry(model, api) {
  const id = String(model?.id ?? "").trim()
  if (!id) return null

  const name = String(model?.magpie_label || model?.display_name || model?.name || id).trim()
  const contextWindow = positiveInt(model?.context_window, model?.context_length, model?.max_input_tokens, model?.contextWindow)
  const rawMaxTokens = positiveInt(model?.max_output_tokens, model?.max_tokens, model?.maxTokens)
  const maxTokens = clampDshMaxTokens(contextWindow, rawMaxTokens)
  const input = extractInputModalities(model)
  const reasoningEfforts = mapReasoningEfforts(extractEfforts(model))

  const entry = { id, name }
  if (contextWindow) entry.contextWindow = contextWindow
  if (maxTokens) entry.maxTokens = maxTokens
  if (input) entry.input = input
  if (reasoningEfforts) entry.reasoningEfforts = reasoningEfforts

  if (api === "openai-responses") {
    entry.compat = { supportsStrictMode: true }
  } else if (api === "anthropic-messages" && needsAdaptiveThinking(id)) {
    entry.compat = { forceAdaptiveThinking: true }
  }

  return entry
}

/**
 * Groups Magpie /v1/models records into the three DSH `llm-pi-ai` provider routes.
 */
export function buildDshProviders(rawModels, gatewayUrl, options = {}) {
  const keyEnv = options.apiKeyEnv || GATEWAY_KEY_REF
  const byRoute = new Map(DSH_ROUTES.map((r) => [r.key, []]))
  const modelToRoute = new Map()

  for (const raw of rawModels || []) {
    if (!raw || typeof raw !== "object" || !raw.id) continue
    const routeKey = routeKeyForModel(raw)
    const routeDef = DSH_ROUTES.find((r) => r.key === routeKey)
    const mapped = mapModelEntry(raw, routeDef.api)
    if (!mapped) continue
    byRoute.get(routeKey).push(mapped)
    modelToRoute.set(mapped.id, routeKey)
  }

  const providers = {}
  for (const route of DSH_ROUTES) {
    const models = byRoute.get(route.key) || []
    if (models.length === 0) continue
    providers[route.key] = {
      displayName: route.displayName,
      apiKeyEnv: keyEnv,
      api: route.api,
      baseURL: routeBaseUrl(route.api, gatewayUrl),
      models,
      streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    }
  }

  return { providers, modelToRoute }
}

export async function fetchMagpieModels(gatewayUrl, options = {}) {
  const base = normalizeGatewayUrl(gatewayUrl) || "http://127.0.0.1:3425"
  const url = `${base}/v1/models`
  const key = options.gatewayKey || DEFAULT_GATEWAY_KEY
  const fetchImpl = options.fetch || globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 10000

  const res = await fetchImpl(url, {
    method: "GET",
    headers: {
      accept: "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!res.ok) {
    throw new Error(`Magpie gateway ${url} returned HTTP ${res.status}`)
  }

  const body = await res.json()
  if (!body || !Array.isArray(body.data)) {
    throw new Error(`Magpie gateway ${url} returned an unexpected /v1/models payload`)
  }
  return body.data
}
