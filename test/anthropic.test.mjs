import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  BridgeError,
  anthropicErrorType,
  blockToAcpParts,
  closestEffort,
  contentBlocksOf,
  estimateInputTokens,
  extractDocumentText,
  extractInstructions,
  formatConversationReplay,
  jsonError,
  jsonResponseFromStream,
  makeAnthropicSseController,
  messageDigest,
  normalizeToolCatalog,
  requestedEffort,
  sanitizeInputSchema,
  toolResultText,
  toolResultToMcpContent,
  trailingMessages,
  validateBody,
} from "../lib/anthropic.mjs"

describe("lib/anthropic.mjs", () => {
  it("validates request bodies and maps status codes to Anthropic error types", async () => {
    assert.throws(() => validateBody(null), err => err instanceof BridgeError && err.statusCode === 400)
    assert.throws(() => validateBody([]), err => err instanceof BridgeError && err.statusCode === 400)
    assert.throws(() => validateBody({ messages: [] }), err => err instanceof BridgeError && err.statusCode === 400)
    assert.doesNotThrow(() => validateBody({ messages: [{ role: "user", content: "hi" }] }))

    assert.equal(anthropicErrorType(400), "invalid_request_error")
    assert.equal(anthropicErrorType(401), "authentication_error")
    assert.equal(anthropicErrorType(403), "permission_error")
    assert.equal(anthropicErrorType(404), "not_found_error")
    assert.equal(anthropicErrorType(429), "rate_limit_error")
    assert.equal(anthropicErrorType(503), "overloaded_error")
    assert.equal(anthropicErrorType(502), "api_error")

    const resp = jsonError(400, "bad input", "bad_input", {
      noRetry: true,
      retryAfter: 5,
      headers: { "X-Custom": "1" },
    })
    assert.equal(resp.status, 400)
    assert.equal(resp.headers.get("X-Magpie-No-Retry"), "true")
    assert.equal(resp.headers.get("Retry-After"), "5")
    assert.equal(resp.headers.get("X-Custom"), "1")
    const payload = await resp.json()
    assert.equal(payload.error.type, "invalid_request_error")
    assert.equal(payload.error.code, "bad_input")
  })

  it("extracts system instructions and estimates input tokens including multimodal blocks", () => {
    assert.equal(extractInstructions({ system: "  Be concise. " }), "Be concise.")
    assert.equal(
      extractInstructions({
        system: [
          { type: "text", text: "Rule 1" },
          { type: "ignored", text: "skip" },
          { type: "text", text: "Rule 2" },
        ],
      }),
      "Rule 1\n\nRule 2",
    )

    const tokens = estimateInputTokens({
      system: "System prompt",
      tools: [{ name: "Read", input_schema: { type: "object", properties: {} } }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect this screenshot" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: [
                { type: "text", text: "Captured" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB".repeat(5000) } },
              ],
            },
          ],
        },
      ],
    })
    // 2 images * 1024 + text tokens, without counting raw base64 chars as text
    assert.ok(tokens >= 2048 && tokens < 2500, `unexpected token estimate: ${tokens}`)
  })

  it("resolves requestedEffort and closestEffort accurately", () => {
    assert.equal(closestEffort(["low", "medium", "high"], "xhigh"), "high")
    assert.equal(closestEffort(["low", "medium", "high"], "minimal"), "low")
    assert.equal(closestEffort(["low", "medium", "high"], "medium"), "medium")

    assert.deepEqual(requestedEffort({ thinking: { type: "disabled" } }, "high", "xhigh"), {
      thinkingEnabled: false,
      effort: null,
    })
    assert.deepEqual(requestedEffort({}, "none", ""), {
      thinkingEnabled: false,
      effort: null,
    })
    assert.deepEqual(requestedEffort({}, "medium", "xhigh"), {
      thinkingEnabled: true,
      effort: "xhigh",
    })
    assert.deepEqual(requestedEffort({ thinking: { budget_tokens: 1024 } }), {
      thinkingEnabled: true,
      effort: "minimal",
    })
    assert.deepEqual(requestedEffort({ thinking: { budget_tokens: 4000 } }), {
      thinkingEnabled: true,
      effort: "low",
    })
    assert.deepEqual(requestedEffort({ thinking: { budget_tokens: 10000 } }), {
      thinkingEnabled: true,
      effort: "medium",
    })
    assert.deepEqual(requestedEffort({ thinking: { budget_tokens: 20000 } }), {
      thinkingEnabled: true,
      effort: "high",
    })
    assert.deepEqual(requestedEffort({ thinking: { budget_tokens: 32000 } }), {
      thinkingEnabled: true,
      effort: "xhigh",
    })
  })

  it("sanitizes complex JSON schemas ($ref, cyclic $ref, const, tuple items, untyped arrays, dangling required)", () => {
    const complex = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $defs: {
        Tag: {
          type: "string",
          minLength: 1,
        },
        Node: {
          type: "object",
          properties: {
            label: { $ref: "#/$defs/Tag" },
            children: {
              type: "array",
              items: { $ref: "#/$defs/Node" },
            },
          },
          required: ["label", "nonExistentProp"],
        },
      },
      properties: {
        mode: { const: "strict" },
        version: { const: 2 },
        tupleField: {
          type: "array",
          items: [{ type: "string" }, { type: "number" }],
        },
        bareArray: {
          type: "array",
          items: { description: "Arbitrary list items" },
        },
        missingItemsArray: {
          type: "array",
        },
        rootNode: { $ref: "#/$defs/Node" },
      },
      required: ["mode", "missingKey", "mode"],
    }

    const clean = sanitizeInputSchema(complex)
    assert.equal(clean.type, "object")
    assert.equal(clean.$defs, undefined)
    assert.equal(clean.$schema, undefined)
    assert.deepEqual(clean.required, ["mode"])

    // `const` lowered to `enum` + inferred primitive type
    assert.deepEqual(clean.properties.mode, { type: "string", enum: ["strict"] })
    assert.deepEqual(clean.properties.version, { type: "integer", enum: [2] })

    // Tuple `items` converted to `anyOf`
    assert.deepEqual(clean.properties.tupleField.items, {
      anyOf: [{ type: "string" }, { type: "number" }],
    })

    // Untyped / missing `items` on arrays defaulted to `type: "string"`
    assert.deepEqual(clean.properties.bareArray.items, {
      type: "string",
      description: "Arbitrary list items",
    })
    assert.deepEqual(clean.properties.missingItemsArray.items, { type: "string" })

    // `$ref` resolved and cyclic `$ref` broken cleanly without stack overflow
    assert.deepEqual(clean.properties.rootNode.properties.label, { type: "string", minLength: 1 })
    assert.deepEqual(clean.properties.rootNode.required, ["label"])
    assert.equal(clean.properties.rootNode.properties.children.type, "array")
    assert.equal(clean.properties.rootNode.properties.children.items.type, "object")

    // Root fallback for non-object schemas
    assert.deepEqual(sanitizeInputSchema(null), { type: "object", properties: {} })
    assert.deepEqual(sanitizeInputSchema(true), { type: "object", properties: {} })

    // normalizeToolCatalog synthesizes web_search schema and deduplicates names
    const catalog = normalizeToolCatalog([
      { type: "web_search_20250305", name: "web_search" },
      { name: "web_search", description: "duplicate" },
      { name: "ping", input_schema: null },
    ])
    assert.equal(catalog.length, 2)
    assert.deepEqual(catalog[0].inputSchema.required, ["query"])
    assert.deepEqual(catalog[1].inputSchema, { type: "object", properties: {} })
  })

  it("computes stable messageDigest regardless of thinking / redacted_thinking blocks", () => {
    const withoutThinking = {
      role: "assistant",
      content: [
        { type: "text", text: "Let me check that file." },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/a.txt" } },
      ],
    }
    const withThinking = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I should read /a.txt first", signature: "oc_123" },
        { type: "redacted_thinking", data: "opaque" },
        { type: "text", text: "" },
        { type: "text", text: "Let me check that file." },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/a.txt" } },
      ],
    }
    assert.equal(messageDigest(withoutThinking), messageDigest(withThinking))
  })

  it("converts multimodal tool_result and extra user blocks into MCP content without base64 text bloat", () => {
    const toolBlock = {
      type: "tool_result",
      tool_use_id: "toolu_img",
      content: [
        { type: "text", text: "Screenshot captured" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" },
        },
        {
          type: "document",
          title: "notes.txt",
          source: { type: "base64", media_type: "text/plain", data: Buffer.from("hello doc").toString("base64") },
        },
      ],
    }
    const extraBlocks = [
      { type: "text", text: "<system-reminder>Stay concise</system-reminder>" },
    ]

    const summary = toolResultText(toolBlock)
    assert.ok(summary.includes("Screenshot captured"))
    assert.ok(summary.includes("[Image: image/png]"))
    assert.ok(!summary.includes("iVBORw0KGgo"), "toolResultText must not inline base64 image bytes")
    assert.ok(summary.includes("hello doc"))

    const mcpParts = toolResultToMcpContent(toolBlock, extraBlocks)
    assert.deepEqual(mcpParts, [
      { type: "text", text: "Screenshot captured" },
      { type: "image", data: "iVBORw0KGgoAAAANSUhEUg==", mimeType: "image/png" },
      { type: "text", text: "[Document: notes.txt]\nhello doc" },
      { type: "text", text: "<system-reminder>Stay concise</system-reminder>" },
    ])
  })

  it("formats conversation replay including multi-turn tool history and assistant prefill", () => {
    assert.equal(extractDocumentText({
      type: "document",
      title: "readme.md",
      source: { type: "text", data: "# Title" },
    }), "[Document: readme.md]\n# Title")

    const parts = blockToAcpParts(contentBlocksOf([
      { type: "text", text: "Hello" },
      { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
    ]))
    assert.deepEqual(parts, [
      { type: "text", text: "Hello" },
      { type: "text", text: "[Image URL: https://example.com/a.png]" },
    ])

    const prefillReplay = formatConversationReplay([
      { role: "user", content: "Return JSON" },
      { role: "assistant", content: "{" },
    ])
    assert.equal(prefillReplay.length, 2)
    assert.ok(prefillReplay[0].text.includes("[Conversation History]"))
    assert.ok(prefillReplay[1].text.includes("Continue the assistant response directly"))
    assert.ok(prefillReplay[1].text.endsWith("{\n") === false && prefillReplay[1].text.includes("{"))

    const trailing = trailingMessages([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
          { type: "text", text: "reminder" },
        ],
      },
    ])
    assert.equal(trailing.isUserLast, true)
    assert.equal(trailing.history.length, 2)
    assert.equal(trailing.toolResults.length, 1)
    assert.equal(trailing.nonToolBlocks.length, 1)
  })

  it("streams SSE blocks and reconstructs non-streaming JSON responses and error codes", async () => {
    let firstFired = 0
    const sse = makeAnthropicSseController({
      model: "opencode-acp/gemini-4-neon",
      inputTokens: 42,
      onFirstEvent: () => { firstFired++ },
    })
    sse.pushThinking("Step 1. ")
    sse.pushThinking("Step 2.")
    sse.pushText("Calling tool...")
    sse.pushToolUse({ id: "toolu_abc", name: "Read", input: { path: "foo.js" } })
    sse.finish({
      usage: { inputTokens: 50, outputTokens: 25, cachedReadTokens: 10 },
    })

    assert.equal(firstFired, 1)
    assert.equal(sse.isStarted(), true)
    assert.equal(sse.isClosed(), true)

    const jsonResp = await jsonResponseFromStream(new Response(sse.stream), "fallback")
    assert.equal(jsonResp.status, 200)
    const msg = await jsonResp.json()
    assert.equal(msg.model, "opencode-acp/gemini-4-neon")
    assert.equal(msg.stop_reason, "tool_use")
    assert.equal(msg.usage.input_tokens, 50)
    assert.equal(msg.usage.output_tokens, 25)
    assert.equal(msg.usage.cache_read_input_tokens, 10)
    assert.equal(msg.content.length, 3)
    assert.equal(msg.content[0].type, "thinking")
    assert.equal(msg.content[0].thinking, "Step 1. Step 2.")
    assert.ok(msg.content[0].signature.startsWith("oc_"))
    assert.deepEqual(msg.content[1], { type: "text", text: "Calling tool..." })
    assert.deepEqual(msg.content[2], {
      type: "tool_use",
      id: "toolu_abc",
      name: "Read",
      input: { path: "foo.js" },
    })

    // Mid-stream error maps back to HTTP status in jsonResponseFromStream
    const errSse = makeAnthropicSseController({ model: "gemini-4-neon", inputTokens: 5 })
    errSse.pushText("partial")
    errSse.fail("quota exceeded", "rate_limit_error")
    const errResp = await jsonResponseFromStream(new Response(errSse.stream), "gemini-4-neon")
    assert.equal(errResp.status, 429)
    const errBody = await errResp.json()
    assert.equal(errBody.error.type, "rate_limit_error")
  })
})
