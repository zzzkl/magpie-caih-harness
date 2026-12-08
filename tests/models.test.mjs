import assert from "node:assert/strict"
import test from "node:test"
import {
  buildDshProviders,
  clampDshMaxTokens,
  mapReasoningEfforts,
  needsAdaptiveThinking,
  normalizeGatewayUrl,
  routeKeyForModel,
} from "../lib/models.mjs"

test("normalizeGatewayUrl strips /v1 and normalizes wildcard bind addresses", () => {
  assert.equal(normalizeGatewayUrl("127.0.0.1:3425"), "http://127.0.0.1:3425")
  assert.equal(normalizeGatewayUrl("0.0.0.0:3425"), "http://127.0.0.1:3425")
  assert.equal(normalizeGatewayUrl(":3425"), "http://127.0.0.1:3425")
  assert.equal(normalizeGatewayUrl("http://127.0.0.1:3425/v1/"), "http://127.0.0.1:3425")
})

test("mapReasoningEfforts preserves wire spellings in DSH canonical order", () => {
  assert.deepEqual(mapReasoningEfforts(["max", "high", "low", "none"]), {
    off: "none",
    low: "low",
    high: "high",
    max: "max",
  })
  assert.deepEqual(mapReasoningEfforts(["light", "high", "extra_high"]), {
    low: "light",
    high: "high",
    xhigh: "extra_high",
  })
  // DSH refuses reasoningEfforts with only "off"
  assert.equal(mapReasoningEfforts(["none"]), undefined)
  assert.equal(mapReasoningEfforts([]), undefined)
  // Unsupported effort names like "ultra" are ignored without breaking valid levels
  assert.deepEqual(mapReasoningEfforts(["low", "medium", "high", "xhigh", "max", "ultra"]), {
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  })
})

test("clampDshMaxTokens keeps DSH compaction headroom", () => {
  assert.equal(clampDshMaxTokens(1048576, 1048576), 458752)
  assert.equal(clampDshMaxTokens(1000000, 384000), 384000)
  assert.equal(clampDshMaxTokens(1000000, 128000), 128000)
  assert.equal(clampDshMaxTokens(272000, 128000), 70464)
  assert.equal(clampDshMaxTokens(0, 32000), 32000)
})

test("needsAdaptiveThinking detects Claude >= 4.6, Gemini, and GLM 5.2/5.3", () => {
  assert.equal(needsAdaptiveThinking("relay/anthropic/claude-opus-5-5"), true)
  assert.equal(needsAdaptiveThinking("anthropic/claude-sonnet-4-6"), true)
  assert.equal(needsAdaptiveThinking("agy-cli/gemini-4-neon"), true)
  assert.equal(needsAdaptiveThinking("zcode/glm-5.3"), true)
  assert.equal(needsAdaptiveThinking("relay/deepseek/deepseek-v4-1-flash"), false)
  assert.equal(needsAdaptiveThinking("relay/bigmodel/glm-5.4"), false)
})

test("routeKeyForModel matches dsh native protocol priority", () => {
  const allThree = ["/v1/chat/completions", "/v1/responses", "/v1/messages"]

  // Non-Claude multi-protocol relay models prefer Chat (/v1/chat/completions) over Responses/Messages
  assert.equal(
    routeKeyForModel({ id: "new-caih-token/deepseek/deepseek-v4-1-flash", native_endpoints: allThree }),
    "magpie",
  )
  assert.equal(
    routeKeyForModel({ id: "new-caih-token/bigmodel/glm-5.4", native_endpoints: allThree }),
    "magpie",
  )
  assert.equal(
    routeKeyForModel({ id: "new-caih-token/openai/gpt-6.2-sol", native_endpoints: allThree }),
    "magpie",
  )

  // Claude models prefer Messages (/v1/messages) when offered
  assert.equal(
    routeKeyForModel({ id: "new-caih-token/anthropic/claude-opus-5-5", native_endpoints: allThree }),
    "magpie-anthropic",
  )
  assert.equal(
    routeKeyForModel({ id: "bedrock/anthropic.claude-sonnet-5", native_endpoints: allThree }),
    "magpie-anthropic",
  )
  // Chat-only Claude stays on magpie
  assert.equal(
    routeKeyForModel({ id: "cursor/claude-opus-5-5@1m", native_endpoints: ["/v1/chat/completions"] }),
    "magpie",
  )

  // Official Responses-first vendors & models
  assert.equal(
    routeKeyForModel({ id: "openai/gpt-5.5", native_endpoints: ["/v1/chat/completions", "/v1/responses"] }),
    "magpie-responses",
  )
  assert.equal(
    routeKeyForModel({ id: "pipellm/o3", native_endpoints: ["/v1/chat/completions", "/v1/responses"] }),
    "magpie-responses",
  )
  assert.equal(
    routeKeyForModel({ id: "copilot/gpt-5.5", native_endpoints: allThree }),
    "magpie-responses",
  )
  assert.equal(
    routeKeyForModel({ id: "bedrock/global.openai.gpt-6-luna", native_endpoints: ["/v1/chat/completions", "/v1/responses"] }),
    "magpie-responses",
  )
  assert.equal(
    routeKeyForModel({ id: "bedrock/openai.gpt-oss-120b", native_endpoints: ["/v1/chat/completions", "/v1/responses"] }),
    "magpie",
  )
  assert.equal(
    routeKeyForModel({ id: "modelscope/deepseek-v4", native_endpoints: ["/v1/chat/completions", "/v1/responses"] }),
    "magpie-responses",
  )

  // Without Chat: Responses takes priority over Messages for non-Claude models
  assert.equal(
    routeKeyForModel({ id: "relay/deepseek/deepseek-v4-1-flash", native_endpoints: ["/v1/responses", "/v1/messages"] }),
    "magpie-responses",
  )
  assert.equal(
    routeKeyForModel({ id: "agy-cli/gemini-4-hydrogen", native_endpoints: ["/v1/messages"] }),
    "magpie-anthropic",
  )

  // Explicit apis field overrides native_endpoints using dshRouteOf priority
  assert.equal(
    routeKeyForModel({ id: "new-caih-token/deepseek/deepseek-v4-1-flash", apis: ["responses"], native_endpoints: allThree }),
    "magpie-responses",
  )
  assert.equal(
    routeKeyForModel({ id: "new-caih-token/deepseek/deepseek-v4-1-flash", apis: ["anthropic"], native_endpoints: allThree }),
    "magpie-anthropic",
  )
  assert.equal(
    routeKeyForModel({ id: "new-caih-token/anthropic/claude-opus-5-5", apis: ["chat"], native_endpoints: allThree }),
    "magpie",
  )
})

test("buildDshProviders splits models into magpie, magpie-responses, and magpie-anthropic", () => {
  const sample = [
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
      id: "new-caih-token/deepseek/deepseek-v4-1-flash",
      magpie_label: "DeepSeek V4.1 Flash · new-caih-token",
      native_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
      context_window: 1000000,
      max_output_tokens: 384000,
      modalities: { input: ["text", "image"] },
      reasoning_levels: ["low", "high", "max"],
    },
    {
      id: "codex/gpt-6.2-sol",
      magpie_label: "GPT-6.2-Sol · ChatGPT",
      native_endpoints: ["/v1/responses"],
      context_window: 500000,
      max_output_tokens: 128000,
      modalities: { input: ["text", "image"] },
      reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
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

  assert.equal(routeKeyForModel(sample[0]), "magpie")
  assert.equal(routeKeyForModel(sample[1]), "magpie")
  assert.equal(routeKeyForModel(sample[2]), "magpie-responses")
  assert.equal(routeKeyForModel(sample[3]), "magpie-anthropic")

  const { providers, modelToRoute } = buildDshProviders(sample, "http://127.0.0.1:3425")
  assert.deepEqual(Object.keys(providers), ["magpie", "magpie-responses", "magpie-anthropic"])
  assert.deepEqual(
    providers.magpie.models.map((m) => m.id),
    ["workbuddy/deepseek-v4.1-flash", "new-caih-token/deepseek/deepseek-v4-1-flash"],
  )
  assert.equal(providers.magpie.baseURL, "http://127.0.0.1:3425/v1")
  assert.equal(providers["magpie-responses"].baseURL, "http://127.0.0.1:3425/v1")
  assert.equal(providers["magpie-anthropic"].baseURL, "http://127.0.0.1:3425")
  assert.deepEqual(providers.magpie.models[0].reasoningEfforts, {
    off: "none",
    low: "low",
    high: "high",
    max: "max",
  })
  assert.deepEqual(providers["magpie-responses"].models[0].compat, { supportsStrictMode: true })
  assert.deepEqual(providers["magpie-anthropic"].models[0].compat, { forceAdaptiveThinking: true })
  assert.equal(modelToRoute.get("codex/gpt-6.2-sol"), "magpie-responses")
  assert.equal(modelToRoute.get("new-caih-token/deepseek/deepseek-v4-1-flash"), "magpie")
})
