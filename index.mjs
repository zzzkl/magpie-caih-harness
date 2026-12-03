// Companion watcher for `caih-harness.agent.js`.
//
// Magpie's Agents page invokes `caih-harness.agent.js` whenever the user clicks
// Connect / Disconnect or updates Caih Harness's model list, writing or clearing
// `~/.caih-harness/.magpie-agent.json`.
//
// Because Caih Harness stores providers in a top-level YAML sequence
// (`profiles/<name>/cordis.patch.yml`) and credentials in a separate 0600 file
// (`.credentials.yaml`), this silent host module watches `.magpie-agent.json`
// and applies Connect / Sync / Disconnect changes atomically to both files.
//
// Exports NO `tool`, NO `auth`, NO `config` — so Magpie shows Caih Harness
// purely as an Agent on the Agents page, with zero tool or provider clutter.

import { existsSync, watch } from "node:fs"
import { AGENT_STATE_FILE, reconcileAgentState, resolveCaihHome } from "./lib/sync.mjs"

let activeRuntime = null

function parseOptions(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {}
  return {
    caihHome: typeof o.caihHome === "string" ? o.caihHome.trim() : "",
    profile: typeof o.profile === "string" ? o.profile.trim() : "",
  }
}

function stopActiveRuntime() {
  if (!activeRuntime) return
  if (activeRuntime.debounce) clearTimeout(activeRuntime.debounce)
  if (activeRuntime.poll) clearInterval(activeRuntime.poll)
  if (activeRuntime.watcher) {
    try {
      activeRuntime.watcher.close()
    } catch {
      // ignore close errors
    }
  }
  activeRuntime = null
}

export default async function magpieCaihHarnessBridge(_input, rawOptions) {
  stopActiveRuntime()
  const options = parseOptions(rawOptions)
  const caihHome = resolveCaihHome(options)
  const tracker = { wasConnected: false }

  const runtime = { watcher: null, poll: null, debounce: null }

  const reconcile = () => {
    try {
      reconcileAgentState({ ...options, caihHome }, tracker)
    } catch (err) {
      console.warn("[magpie-caih-harness] reconcile failed:", err?.message || err)
    }
  }

  const scheduleReconcile = () => {
    if (runtime.debounce) clearTimeout(runtime.debounce)
    runtime.debounce = setTimeout(() => {
      runtime.debounce = null
      reconcile()
    }, 150)
    runtime.debounce.unref?.()
  }

  const ensureWatcher = () => {
    if (runtime.watcher || !existsSync(caihHome)) return
    try {
      const w = watch(caihHome, (_eventType, filename) => {
        if (!filename || String(filename) === AGENT_STATE_FILE) {
          scheduleReconcile()
        }
      })
      w.on("error", () => {
        try { w.close() } catch {}
        if (runtime.watcher === w) runtime.watcher = null
      })
      w.unref?.()
      runtime.watcher = w
    } catch {
      // Fallback poll below handles environments where fs.watch is unavailable
    }
  }

  reconcile()
  ensureWatcher()

  // Lightweight fallback poll (handles atomic renames, newly created `~/.caih-harness`,
  // and ensures Connect/Disconnect state always converges even if fs.watch misses an event).
  runtime.poll = setInterval(() => {
    ensureWatcher()
    reconcile()
  }, 2000)
  runtime.poll.unref?.()

  activeRuntime = runtime
  return {}
}

export const _internal = {
  parseOptions,
  stopActiveRuntime,
  reconcileAgentState,
}
