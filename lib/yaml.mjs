// Zero-dependency YAML helpers for Caih Harness (DSH 0.2+) config files.
//
// In Magpie's Bun plugin host (`magpie-bun`), `Bun.YAML.parse` is built-in.
// A compact fallback parser is included so the package also parses standard
// DSH YAML files (`cordis.patch.yml`, `.credentials.yaml`) cleanly under Node.js
// with zero external dependencies.

const YAML_BOOL_OR_NULL = /^(?:true|false|yes|no|on|off|null|~|y|n)$/i
const YAML_NUMBER = /^[+-]?(?:0x[0-9a-f]+|0o[0-7]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.inf|\.nan)$/i
const SAFE_PLAIN_VALUE = /^[A-Za-z0-9_./@+-][A-Za-z0-9_./@+: -]*$/
const SAFE_PLAIN_KEY = /^[A-Za-z0-9_-]+$/

function needsKeyQuoting(key) {
  if (!key) return true
  if (YAML_BOOL_OR_NULL.test(key) || YAML_NUMBER.test(key)) return true
  return !SAFE_PLAIN_KEY.test(key)
}

function needsStringQuoting(str) {
  if (str === "") return true
  if (str !== str.trim()) return true
  if (YAML_BOOL_OR_NULL.test(str) || YAML_NUMBER.test(str)) return true
  if (/[\n\r\t:#{}\[\],&*?|<>=!%@`"'\\]/.test(str)) return true
  if (/^[-?]/.test(str)) return true
  return !SAFE_PLAIN_VALUE.test(str)
}

export function formatScalar(value) {
  if (value === null || value === undefined) return "null"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null"
  const str = String(value)
  return needsStringQuoting(str) ? JSON.stringify(str) : str
}

export function formatKey(key) {
  return needsKeyQuoting(key) ? JSON.stringify(key) : key
}

function isSimpleFlowArray(arr) {
  return (
    arr.length > 0 &&
    arr.length <= 6 &&
    arr.every((v) => typeof v === "string" && !needsStringQuoting(v))
  )
}

/**
 * Deterministic 2-space YAML serializer tailored for DSH config blocks.
 * Keeps key insertion order, uses flow arrays for short modality lists like
 * `input: [text, image]`, and quotes YAML 1.1 boolean-like keys such as `"off"`.
 */
export function stringifyYaml(value, indent = 0, options = {}) {
  const pad = " ".repeat(indent)
  if (value === null || value === undefined || typeof value !== "object") {
    return `${pad}${formatScalar(value)}`
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`
    const lines = []
    for (const item of value) {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined)
        if (entries.length === 0) {
          lines.push(`${pad}- {}`)
          continue
        }
        const [firstKey, firstVal] = entries[0]
        const firstRendered = renderEntry(firstKey, firstVal, indent + 2, options)
        lines.push(`${pad}- ${firstRendered[0].slice(indent + 2)}`)
        for (let i = 1; i < firstRendered.length; i++) {
          lines.push(firstRendered[i])
        }
        for (let i = 1; i < entries.length; i++) {
          const [k, v] = entries[i]
          lines.push(...renderEntry(k, v, indent + 2, options))
        }
      } else if (Array.isArray(item)) {
        if (item.length === 0) {
          lines.push(`${pad}- []`)
        } else {
          lines.push(`${pad}-`)
          lines.push(stringifyYaml(item, indent + 2, options))
        }
      } else {
        lines.push(`${pad}- ${formatScalar(item)}`)
      }
    }
    return lines.join("\n")
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return `${pad}{}`
  const lines = []
  for (const [k, v] of entries) {
    lines.push(...renderEntry(k, v, indent, options))
  }
  return lines.join("\n")
}

function renderEntry(key, value, indent, options) {
  const pad = " ".repeat(indent)
  const k = formatKey(key)
  if (value === null || value === undefined || typeof value !== "object") {
    return [`${pad}${k}: ${formatScalar(value)}`]
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}${k}: []`]
    if (options.flowArrayKeys?.has(key) && isSimpleFlowArray(value)) {
      return [`${pad}${k}: [${value.join(", ")}]`]
    }
    return [`${pad}${k}:`, stringifyYaml(value, indent + 2, options)]
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return [`${pad}${k}: {}`]
  return [`${pad}${k}:`, stringifyYaml(value, indent + 2, options)]
}

// ---- Minimal fallback YAML parser (used only when Bun.YAML is unavailable) ----

function stripInlineComment(line) {
  let quote = ""
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++
      } else if (ch === quote) {
        quote = ""
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function parseScalar(raw) {
  const s = raw.trim()
  if (s === "" || s === "null" || s === "~") return null
  if (s === "true") return true
  if (s === "false") return false
  if (s === "[]") return []
  if (s === "{}") return {}
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return splitFlow(inner).map(parseScalar)
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return {}
    const obj = {}
    for (const part of splitFlow(inner)) {
      const idx = findColon(part)
      if (idx > 0) {
        const k = String(parseScalar(part.slice(0, idx)))
        obj[k] = parseScalar(part.slice(idx + 1))
      }
    }
    return obj
  }
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s)
    } catch {
      return s.slice(1, -1)
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (Number.isFinite(n)) return n
  }
  return s
}

function splitFlow(text) {
  const parts = []
  let cur = ""
  let quote = ""
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      cur += ch
      if (ch === "\\" && quote === '"') {
        if (i + 1 < text.length) cur += text[++i]
      } else if (ch === quote) {
        quote = ""
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
    } else if (ch === "[" || ch === "{") {
      depth++
      cur += ch
    } else if (ch === "]" || ch === "}") {
      depth--
      cur += ch
    } else if (ch === "," && depth === 0) {
      parts.push(cur.trim())
      cur = ""
    } else {
      cur += ch
    }
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

function findColon(text) {
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && quote === '"') i++
      else if (ch === quote) quote = ""
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      return i
    }
  }
  return -1
}

function fallbackParseYaml(source) {
  const lines = source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((raw) => {
      const cleaned = stripInlineComment(raw)
      const trimmed = cleaned.trim()
      if (!trimmed) return null
      const indent = cleaned.length - cleaned.trimStart().length
      return { indent, text: trimmed }
    })
    .filter(Boolean)

  if (lines.length === 0) return null

  let pos = 0

  function parseNode(minIndent) {
    if (pos >= lines.length || lines[pos].indent < minIndent) return null
    const line = lines[pos]
    if (line.text === "-" || line.text.startsWith("- ")) {
      return parseSequence(line.indent)
    }
    if (findColon(line.text) !== -1) {
      return parseMapping(line.indent)
    }
    pos++
    return parseScalar(line.text)
  }

  function parseSequence(seqIndent) {
    const arr = []
    while (pos < lines.length && lines[pos].indent === seqIndent && (lines[pos].text === "-" || lines[pos].text.startsWith("- "))) {
      const rest = lines[pos].text === "-" ? "" : lines[pos].text.slice(2).trim()
      pos++
      if (!rest) {
        arr.push(pos < lines.length && lines[pos].indent > seqIndent ? parseNode(lines[pos].indent) : null)
        continue
      }
      const colonIdx = findColon(rest)
      if (colonIdx !== -1 && !rest.startsWith("{") && !rest.startsWith("[")) {
        const obj = {}
        const itemIndent = seqIndent + 2
        const k = String(parseScalar(rest.slice(0, colonIdx)))
        const valText = rest.slice(colonIdx + 1).trim()
        if (valText) {
          obj[k] = parseScalar(valText)
        } else if (pos < lines.length && lines[pos].indent > itemIndent) {
          obj[k] = parseNode(lines[pos].indent)
        } else {
          obj[k] = null
        }
        if (pos < lines.length && lines[pos].indent === itemIndent) {
          Object.assign(obj, parseMapping(itemIndent))
        }
        arr.push(obj)
      } else {
        arr.push(parseScalar(rest))
      }
    }
    return arr
  }

  function parseMapping(mapIndent) {
    const obj = {}
    while (pos < lines.length && lines[pos].indent === mapIndent) {
      const line = lines[pos]
      if (line.text === "-" || line.text.startsWith("- ")) break
      const colonIdx = findColon(line.text)
      if (colonIdx === -1) break
      const k = String(parseScalar(line.text.slice(0, colonIdx)))
      const valText = line.text.slice(colonIdx + 1).trim()
      pos++
      if (valText) {
        obj[k] = parseScalar(valText)
      } else if (pos < lines.length && lines[pos].indent > mapIndent) {
        obj[k] = parseNode(lines[pos].indent)
      } else {
        obj[k] = null
      }
    }
    return obj
  }

  return parseNode(lines[0].indent)
}

export function parseYaml(source) {
  if (!source || !source.trim()) return null
  if (typeof globalThis.Bun?.YAML?.parse === "function") {
    return globalThis.Bun.YAML.parse(source)
  }
  return fallbackParseYaml(source)
}
