import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {
  buildDshProviders,
  DEFAULT_GATEWAY_KEY,
  DSH_ROUTE_KEYS,
  fetchMagpieModels,
  GATEWAY_KEY_REF,
  resolveGatewayUrl,
} from "./models.mjs"
import { parseYaml, stringifyYaml } from "./yaml.mjs"

export const AGENT_STATE_FILE = ".magpie-agent.json"

const FLOW_ARRAY_KEYS = new Set(["input"])
const DSH_PI_ROW_ID = "llm-pi-ai"
const DSH_PI_PLUGIN_NAME = "@deepseek-ai/dsh-llm-pi-ai"
const DEFAULT_MODEL_ROW_ID = "agent-default-model"

export function expandHome(p, home = homedir()) {
  if (!p || typeof p !== "string") return ""
  const trimmed = p.trim()
  if (trimmed === "~") return home
  if (trimmed.startsWith("~/")) return join(home, trimmed.slice(2))
  return trimmed
}

export function resolveCaihHome(options = {}, env = process.env, home = homedir()) {
  const fromOption = expandHome(options.caihHome, home)
  if (fromOption) return fromOption
  const fromEnv = expandHome(env.CAIH_HARNESS_HOME, home)
  if (fromEnv) return fromEnv
  return join(home, ".caih-harness")
}

export function discoverProfiles(caihHome, options = {}) {
  const requested = typeof options.profile === "string" ? options.profile.trim() : ""
  const profilesDir = join(caihHome, "profiles")
  if (requested) {
    return [{
      name: requested,
      patchPath: join(profilesDir, requested, "cordis.patch.yml"),
    }]
  }

  const found = []
  if (existsSync(profilesDir)) {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue
      const patchPath = join(profilesDir, entry.name, "cordis.patch.yml")
      if (existsSync(patchPath)) {
        found.push({ name: entry.name, patchPath })
      }
    }
  }

  found.sort((a, b) => {
    if (a.name === "desktop") return -1
    if (b.name === "desktop") return 1
    return a.name.localeCompare(b.name)
  })

  if (found.length === 0) {
    found.push({
      name: "desktop",
      patchPath: join(profilesDir, "desktop", "cordis.patch.yml"),
    })
  }
  return found
}

/**
 * Splits a `cordis.patch.yml` document into leading comments (`head`) and
 * top-level `- ...` list entries while keeping every untouched entry (including
 * `# >>> corp-sync managed` blocks and inline comments) byte-for-byte intact.
 */
export function splitPatchFile(content) {
  const normalized = content.replace(/\r\n/g, "\n")
  if (!normalized.trim() || normalized.trim() === "[]") {
    return { head: [], items: [] }
  }
  const lines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n")
  const head = []
  const items = []
  let current = null

  for (const line of lines) {
    if (/^- /.test(line) || line === "-") {
      if (current) items.push(current)
      current = { lines: [line], trailingComments: [] }
    } else if (!current) {
      head.push(line)
    } else {
      current.lines.push(line)
    }
  }
  if (current) items.push(current)

  for (const item of items) {
    while (item.lines.length > 1) {
      const last = item.lines[item.lines.length - 1]
      if (last.trim() === "" || /^#/.test(last)) {
        item.trailingComments.unshift(item.lines.pop())
      } else {
        break
      }
    }
    const idMatch = item.lines[0].match(/^-\s+id:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/)
    item.id = idMatch ? (idMatch[1] || idMatch[2] || idMatch[3]) : ""
  }

  return { head, items }
}

function joinPatchFile(head, items) {
  const lines = [...head]
  for (const item of items) {
    lines.push(...item.lines)
    if (item.trailingComments?.length) {
      lines.push(...item.trailingComments)
    }
  }
  if (items.length === 0) {
    lines.push("[]")
  }
  return `${lines.join("\n")}\n`
}

function parsePatchItem(item) {
  const parsed = parseYaml(item.lines.join("\n"))
  if (Array.isArray(parsed) && parsed.length === 1 && parsed[0] && typeof parsed[0] === "object") {
    return parsed[0]
  }
  throw new Error(`Unable to parse patch entry "${item.id || "unknown"}"`)
}

function renderPatchItem(obj) {
  return stringifyYaml([obj], 0, { flowArrayKeys: FLOW_ARRAY_KEYS }).split("\n")
}

function preserveUserCompat(existingRoute, nextRoute) {
  if (!existingRoute || typeof existingRoute !== "object") return nextRoute
  if (existingRoute.api !== nextRoute.api) return nextRoute

  const oldCompatById = new Map()
  if (Array.isArray(existingRoute.models)) {
    for (const m of existingRoute.models) {
      if (m?.id && m.compat && typeof m.compat === "object") {
        oldCompatById.set(m.id, m.compat)
      }
    }
  }

  const mergedModels = nextRoute.models.map((m) => {
    const oldCompat = oldCompatById.get(m.id)
    if (!oldCompat) return m
    return {
      ...m,
      compat: { ...oldCompat, ...(m.compat || {}) },
    }
  })

  const mergedRoute = { ...existingRoute }
  mergedRoute.displayName = nextRoute.displayName
  mergedRoute.apiKeyEnv = nextRoute.apiKeyEnv
  mergedRoute.api = nextRoute.api
  mergedRoute.baseURL = nextRoute.baseURL
  mergedRoute.models = mergedModels
  mergedRoute.streamIdleTimeoutMs = nextRoute.streamIdleTimeoutMs
  return mergedRoute
}

function findLastItemIndex(items, id) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].id === id) return i
  }
  return -1
}

export function patchCordisContent(existingContent, nextProviders, modelToRoute) {
  const { head, items } = splitPatchFile(existingContent || "")
  const piIndex = findLastItemIndex(items, DSH_PI_ROW_ID)

  let piObj
  if (piIndex >= 0) {
    piObj = parsePatchItem(items[piIndex])
  } else {
    piObj = {
      id: DSH_PI_ROW_ID,
      name: DSH_PI_PLUGIN_NAME,
      config: { providers: {} },
    }
  }

  if (!piObj.config || typeof piObj.config !== "object") piObj.config = {}
  if (!piObj.config.providers || typeof piObj.config.providers !== "object") piObj.config.providers = {}

  const existingProviders = piObj.config.providers
  const updatedProviders = {}

  for (const [k, v] of Object.entries(existingProviders)) {
    if (!DSH_ROUTE_KEYS.has(k)) {
      updatedProviders[k] = v
    }
  }

  for (const [routeKey, routeCfg] of Object.entries(nextProviders)) {
    updatedProviders[routeKey] = preserveUserCompat(existingProviders[routeKey], routeCfg)
  }

  piObj.config.providers = updatedProviders
  const renderedPiLines = renderPatchItem(piObj)

  if (piIndex >= 0) {
    items[piIndex] = {
      ...items[piIndex],
      id: DSH_PI_ROW_ID,
      lines: renderedPiLines,
    }
  } else {
    items.push({
      id: DSH_PI_ROW_ID,
      lines: renderedPiLines,
      trailingComments: [],
    })
  }

  const defaultIdx = findLastItemIndex(items, DEFAULT_MODEL_ROW_ID)
  if (defaultIdx >= 0 && modelToRoute instanceof Map) {
    try {
      const defObj = parsePatchItem(items[defaultIdx])
      const curProvider = defObj?.config?.provider
      const curModel = defObj?.config?.model
      if (DSH_ROUTE_KEYS.has(curProvider) && typeof curModel === "string") {
        const targetRoute = modelToRoute.get(curModel)
        if (targetRoute && targetRoute !== curProvider) {
          defObj.config.provider = targetRoute
          items[defaultIdx] = {
            ...items[defaultIdx],
            lines: renderPatchItem(defObj),
          }
        }
      }
    } catch {
      // Leave custom default-model block untouched if unparseable.
    }
  }

  return joinPatchFile(head, items)
}

export function disconnectCordisContent(existingContent) {
  if (!existingContent || !existingContent.trim()) return existingContent || ""
  const { head, items } = splitPatchFile(existingContent)
  const piIndex = findLastItemIndex(items, DSH_PI_ROW_ID)
  if (piIndex < 0) return existingContent

  const piObj = parsePatchItem(items[piIndex])
  const providers = piObj?.config?.providers
  if (!providers || typeof providers !== "object") return existingContent

  let removed = false
  for (const routeKey of DSH_ROUTE_KEYS) {
    if (routeKey in providers) {
      delete providers[routeKey]
      removed = true
    }
  }
  if (!removed) return existingContent

  if (Object.keys(providers).length === 0) {
    delete piObj.config.providers
  }
  if (Object.keys(piObj.config).length === 0) {
    delete piObj.config
  }

  const remainingKeys = Object.keys(piObj).filter((k) => k !== "id" && k !== "name")
  if (remainingKeys.length === 0) {
    const trailing = items[piIndex].trailingComments || []
    items.splice(piIndex, 1)
    if (trailing.length > 0 && items.length > 0) {
      items[Math.max(0, piIndex - 1)].trailingComments.push(...trailing)
    }
  } else {
    items[piIndex] = {
      ...items[piIndex],
      lines: renderPatchItem(piObj),
    }
  }

  return joinPatchFile(head, items)
}

function isMagpieKey(value) {
  return typeof value === "string" && (value === "magpie" || value.startsWith("magpie-"))
}

export function patchCredentialsContent(existingContent, gatewayKey = DEFAULT_GATEWAY_KEY) {
  const parsed = existingContent && existingContent.trim() ? parseYaml(existingContent) : null
  if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
    throw new Error(".credentials.yaml is not a YAML mapping")
  }
  const doc = parsed && typeof parsed === "object" ? { ...parsed } : { version: 1 }
  if (doc.version !== undefined && doc.version !== 1 && doc.version !== "1") {
    return { content: existingContent, skipped: true }
  }
  if (doc.version === undefined) doc.version = 1
  if (!doc.refs || typeof doc.refs !== "object" || Array.isArray(doc.refs)) {
    doc.refs = {}
  } else {
    doc.refs = { ...doc.refs }
  }

  const existing = doc.refs[GATEWAY_KEY_REF]
  if (typeof existing === "string" && existing.length > 0 && !isMagpieKey(existing)) {
    return { content: existingContent, skipped: false, keptCustomKey: true }
  }

  doc.refs[GATEWAY_KEY_REF] = gatewayKey
  return { content: `${stringifyYaml(doc, 0)}\n`, skipped: false, keptCustomKey: false }
}

export function disconnectCredentialsContent(existingContent) {
  if (!existingContent || !existingContent.trim()) return existingContent || ""
  const parsed = parseYaml(existingContent)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return existingContent
  if (parsed.version !== 1 && parsed.version !== "1") return existingContent
  if (!parsed.refs || typeof parsed.refs !== "object") return existingContent
  if (!isMagpieKey(parsed.refs[GATEWAY_KEY_REF])) return existingContent

  const doc = { ...parsed, refs: { ...parsed.refs } }
  delete doc.refs[GATEWAY_KEY_REF]
  return `${stringifyYaml(doc, 0)}\n`
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex")
}

function writeAtomic(filePath, content, mode = 0o600) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.magpie-tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, { encoding: "utf8", mode })
  try {
    chmodSync(tmp, mode)
  } catch {
    // Best-effort on platforms where chmod is restricted
  }
  renameSync(tmp, filePath)
}

function readExisting(filePath) {
  try {
    return { exists: true, content: readFileSync(filePath, "utf8"), mode: statSync(filePath).mode & 0o777 }
  } catch {
    return { exists: false, content: "", mode: 0o600 }
  }
}

export function applyProvidersToCaihHarness({
  caihHome,
  providers,
  modelToRoute,
  gatewayKey = DEFAULT_GATEWAY_KEY,
  profile,
}) {
  const profiles = discoverProfiles(caihHome, { profile })
  const profileResults = []
  let anyChanged = false

  for (const p of profiles) {
    const cur = readExisting(p.patchPath)
    const nextContent = patchCordisContent(cur.content, providers, modelToRoute)
    const changed = !cur.exists || sha256(cur.content) !== sha256(nextContent)
    if (changed) {
      writeAtomic(p.patchPath, nextContent, cur.exists ? (cur.mode || 0o600) : 0o600)
      anyChanged = true
    }
    profileResults.push({
      name: p.name,
      patchPath: p.patchPath,
      changed,
    })
  }

  const credsPath = join(caihHome, ".credentials.yaml")
  const curCreds = readExisting(credsPath)
  const credPatch = patchCredentialsContent(curCreds.content, gatewayKey)
  const credsChanged = !credPatch.skipped && (!curCreds.exists || sha256(curCreds.content) !== sha256(credPatch.content))
  if (credsChanged) {
    writeAtomic(credsPath, credPatch.content, 0o600)
    anyChanged = true
  }

  const modelCount = Object.values(providers || {}).reduce(
    (sum, route) => sum + (Array.isArray(route?.models) ? route.models.length : 0),
    0,
  )

  return {
    ok: true,
    caihHome,
    syncedAt: new Date().toISOString(),
    changed: anyChanged,
    profiles: profileResults,
    credentialsPath: credsPath,
    credentialsChanged: credsChanged,
    modelCount,
  }
}

export async function syncCaihHarness(options = {}) {
  const caihHome = resolveCaihHome(options)
  const gatewayUrl = resolveGatewayUrl(options)
  const gatewayKey = options.gatewayKey || DEFAULT_GATEWAY_KEY
  const rawModels = options.models || await fetchMagpieModels(gatewayUrl, {
    gatewayKey,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  })

  const { providers, modelToRoute } = buildDshProviders(rawModels, gatewayUrl)
  const res = applyProvidersToCaihHarness({
    caihHome,
    providers,
    modelToRoute,
    gatewayKey,
    profile: options.profile,
  })

  return { ...res, gatewayUrl }
}

export function disconnectCaihHarness(options = {}) {
  const caihHome = resolveCaihHome(options)
  const profiles = discoverProfiles(caihHome, options)
  const profileResults = []
  let anyChanged = false

  for (const profile of profiles) {
    const cur = readExisting(profile.patchPath)
    if (!cur.exists) {
      profileResults.push({ name: profile.name, patchPath: profile.patchPath, changed: false })
      continue
    }
    const nextContent = disconnectCordisContent(cur.content)
    const changed = sha256(cur.content) !== sha256(nextContent)
    if (changed) {
      writeAtomic(profile.patchPath, nextContent, cur.mode || 0o600)
      anyChanged = true
    }
    profileResults.push({ name: profile.name, patchPath: profile.patchPath, changed })
  }

  const credsPath = join(caihHome, ".credentials.yaml")
  const curCreds = readExisting(credsPath)
  let credsChanged = false
  if (curCreds.exists) {
    const nextCreds = disconnectCredentialsContent(curCreds.content)
    credsChanged = sha256(curCreds.content) !== sha256(nextCreds)
    if (credsChanged) {
      writeAtomic(credsPath, nextCreds, 0o600)
      anyChanged = true
    }
  }

  return {
    ok: true,
    caihHome,
    changed: anyChanged,
    profiles: profileResults,
    credentialsPath: credsPath,
    credentialsChanged: credsChanged,
  }
}

/**
 * Reconciles `~/.caih-harness/.magpie-agent.json` (written/cleared by Magpie's
 * native Agents page via `caih-harness.agent.js`) with Caih Harness's real
 * `cordis.patch.yml` and `.credentials.yaml`.
 */
export function reconcileAgentState(options = {}, tracker = { wasConnected: false }) {
  const caihHome = resolveCaihHome(options)
  const statePath = join(caihHome, AGENT_STATE_FILE)
  const cur = readExisting(statePath)

  if (!cur.exists) {
    if (tracker.wasConnected) {
      tracker.wasConnected = false
      return { action: "disconnect", ...disconnectCaihHarness({ ...options, caihHome }) }
    }
    return { action: "idle", caihHome, changed: false }
  }

  let parsed = null
  try {
    parsed = cur.content.trim() ? JSON.parse(cur.content) : {}
  } catch {
    // Mid-write or corrupted JSON; wait for next tick
    return { action: "skip", caihHome, changed: false }
  }

  if (parsed?.connected === true && parsed?.providers && typeof parsed.providers === "object") {
    tracker.wasConnected = true
    const modelToRoute = new Map(Object.entries(parsed.modelToRoute || {}))
    const res = applyProvidersToCaihHarness({
      caihHome,
      providers: parsed.providers,
      modelToRoute,
      gatewayKey: typeof parsed.apiKey === "string" && parsed.apiKey ? parsed.apiKey : DEFAULT_GATEWAY_KEY,
      profile: options.profile,
    })
    return { action: "connect", ...res }
  }

  // Magpie's Agents page disconnected Caih Harness and cleared its keys from `.magpie-agent.json`
  tracker.wasConnected = false
  return { action: "disconnect", ...disconnectCaihHarness({ ...options, caihHome }) }
}
