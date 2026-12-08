import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  buildCompat,
  clampDshMaxTokens,
  DEFAULT_GATEWAY_KEY,
  DSH_HEADROOM,
  DSH_ROUTES,
  GATEWAY_KEY_REF,
  mapReasoningEfforts,
  needsAdaptiveThinking,
  normalizeGatewayBaseUrl,
  routeBaseUrl,
  routeKeyForModel,
  STREAM_IDLE_TIMEOUT_MS,
} from "./routing.mjs"

export {
  clampDshMaxTokens,
  DEFAULT_GATEWAY_KEY,
  DSH_HEADROOM,
  DSH_ROUTES,
  GATEWAY_KEY_REF,
  mapReasoningEfforts,
  needsAdaptiveThinking,
  routeBaseUrl,
  routeKeyForModel,
  STREAM_IDLE_TIMEOUT_MS,
}

export const DSH_ROUTE_KEYS = new Set(DSH_ROUTES.map((r) => r.key))

export function normalizeGatewayUrl(raw) {
  return normalizeGatewayBaseUrl(raw)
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
  const compat = buildCompat(api, id)

  const entry = { id, name }
  if (contextWindow) entry.contextWindow = contextWindow
  if (maxTokens) entry.maxTokens = maxTokens
  if (input) entry.input = input
  if (reasoningEfforts) entry.reasoningEfforts = reasoningEfforts
  if (compat) entry.compat = compat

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
