import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  conversationKey,
  OpencodeAcpBridgePlugin,
  PROVIDER_ID,
  resetBridgeStateForTests,
  resolveModelSpec,
} from "../index.mjs"
import { activeSessions } from "../lib/acp-session.mjs"
import { removeDirSafe } from "../lib/opencode-cli.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MOCK_CLI = path.join(__dirname, "fixtures", "mock-opencode-acp.mjs")

function readJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return []
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line))
}

async function readSseEvents(response) {
  const text = await response.text()
  const events = []
  let currentEvent = ""
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim()
    } else if (line.startsWith("data:")) {
      const raw = line.slice(5).trim()
      if (!raw) continue
      events.push({ event: currentEvent, data: JSON.parse(raw) })
    }
  }
  return events
}

describe("OpencodeAcpBridgePlugin mock ACP integration", () => {
  let tmpDir
  let logFile
  let cacheFile
  let prevBin
  let prevCache
  let prevLog
  let prevSignedOut

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-bridge-test-"))
    logFile = path.join(tmpDir, "mock-acp.jsonl")
    cacheFile = path.join(tmpDir, "catalog-cache.json")
    prevBin = process.env.OPENCODE_ACP_BIN
    prevCache = process.env.OPENCODE_ACP_CATALOG_CACHE
    prevLog = process.env.MOCK_ACP_LOG
    prevSignedOut = process.env.MOCK_ACP_SIGNED_OUT

    process.env.OPENCODE_ACP_BIN = MOCK_CLI
    process.env.OPENCODE_ACP_CATALOG_CACHE = cacheFile
    process.env.MOCK_ACP_LOG = logFile
    delete process.env.MOCK_ACP_SIGNED_OUT
  })

  afterEach(async () => {
    delete process.env.MOCK_ACP_SIGNED_OUT
    if (fs.existsSync(logFile)) fs.unlinkSync(logFile)
    await resetBridgeStateForTests()
    assert.equal(activeSessions.size, 0, "all ACP sessions should be cleaned up after each test")
  })

  after(async () => {
    await resetBridgeStateForTests()
    if (prevBin === undefined) delete process.env.OPENCODE_ACP_BIN
    else process.env.OPENCODE_ACP_BIN = prevBin
    if (prevCache === undefined) delete process.env.OPENCODE_ACP_CATALOG_CACHE
    else process.env.OPENCODE_ACP_CATALOG_CACHE = prevCache
    if (prevLog === undefined) delete process.env.MOCK_ACP_LOG
    else process.env.MOCK_ACP_LOG = prevLog
    if (prevSignedOut === undefined) delete process.env.MOCK_ACP_SIGNED_OUT
    else process.env.MOCK_ACP_SIGNED_OUT = prevSignedOut
    await removeDirSafe(tmpDir)
  })

  it("handles auth discovery, signed-out failure, model catalog refresh, and resolveModelSpec", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    assert.equal(plugin.auth.provider, PROVIDER_ID)
    assert.equal(plugin.auth.cli.installed(), true)

    // Signed-out failure path
    process.env.MOCK_ACP_SIGNED_OUT = "1"
    const failedAuth = await plugin.auth.methods[0].authorize()
    assert.equal(failedAuth.method, "auto")
    const failedCb = await failedAuth.callback()
    assert.equal(failedCb.type, "failed")
    assert.match(failedCb.error, /not signed in/i)

    // Signed-in success path
    delete process.env.MOCK_ACP_SIGNED_OUT
    const okAuth = await plugin.auth.methods[0].authorize()
    assert.equal(okAuth.method, "auto")
    const cb = await okAuth.callback()
    assert.equal(cb.type, "success")
    assert.equal(cb.key, "opencode-acp")
    assert.equal(cb.metadata?.email, "test-user@example.com")

    const models = await plugin.provider.models({}, { refresh: true })
    assert.ok(models["gemini-4-neon"])
    assert.ok(models["gemini-4-carbon"])
    assert.equal(models[Symbol.for("magpie.fellBack")], undefined)
    assert.deepEqual(Object.keys(models["gemini-4-neon"].variants), ["low", "medium", "high", "xhigh"])
    assert.deepEqual(Object.keys(models["gemini-4-carbon"].variants), ["low", "medium", "high"])

    const spec = resolveModelSpec({ models: [{ id: "gemini-4-neon", acpId: "google-ai-plan/gemini-4-neon" }] }, "opencode-acp/gemini-4-neon-low[1m]")
    assert.equal(spec.model.id, "gemini-4-neon")
    assert.equal(spec.suffixEffort, "low")
  })

  it("serves /v1/messages/count_tokens locally without spawning ACP sessions", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()

    const bad = await client.fetch("http://opencode-acp.local/v1/messages/count_tokens", {
      method: "POST",
      body: JSON.stringify({ invalid: true }),
    })
    assert.equal(bad.status, 400)

    const good = await client.fetch("http://opencode-acp.local/v1/messages/count_tokens?beta=true", {
      method: "POST",
      body: JSON.stringify({
        system: "Be brief.",
        messages: [{ role: "user", content: "Hello world!" }],
      }),
    })
    assert.equal(good.status, 200)
    const data = await good.json()
    assert.ok(Number.isInteger(data.input_tokens) && data.input_tokens > 0)
    assert.equal(readJsonLines(logFile).length, 0)
  })

  it("reuses idle sessions across turns, strips thinking in prefix matching, syncs updated tools, and resets default effort", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    const headers = {
      "Content-Type": "application/json",
      "x-magpie-session": "sess-reuse-1",
      "x-magpie-work-dir": "C:\\project",
    }

    // Turn 1: explicit low effort, tool [Alpha]
    const turn1Messages = [{ role: "user", content: "First question" }]
    const r1 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { ...headers, "x-magpie-effort": "low" },
      body: JSON.stringify({
        model: "opencode-acp/gemini-4-neon",
        stream: false,
        system: "Main coding agent prompt",
        tools: [{ name: "Alpha", description: "Tool A", input_schema: { type: "object", properties: {} } }],
        messages: turn1Messages,
      }),
    })
    assert.equal(r1.status, 200)
    const m1 = await r1.json()
    assert.equal(m1.stop_reason, "end_turn")
    const text1 = m1.content.find(b => b.type === "text")?.text || ""
    assert.match(text1, /effort=low/)
    assert.match(text1, /tools=\[Alpha\]/)
    // Response included a thinking block
    assert.ok(m1.content.some(b => b.type === "thinking"))

    // Auxiliary request (e.g., title generator with different system prompt) must NOT evict main session
    const auxResp = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-acp/gemini-4-carbon",
        stream: false,
        system: "Generate a 3-word title.",
        messages: turn1Messages,
      }),
    })
    assert.equal(auxResp.status, 200)
    assert.notEqual(
      conversationKey({ messages: turn1Messages }, "sess-reuse-1", "C:\\project", "Main coding agent prompt"),
      conversationKey({ messages: turn1Messages }, "sess-reuse-1", "C:\\project", "Generate a 3-word title."),
    )

    // Turn 2 on main session: client strips `thinking` block from assistant history, omits effort (should reset to high!), and changes tools to [Alpha, Beta]
    const strippedAssistantContent = m1.content.filter(b => b.type !== "thinking")
    const turn2Messages = [
      ...turn1Messages,
      { role: "assistant", content: strippedAssistantContent },
      { role: "user", content: "Second question" },
    ]
    const r2 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-acp/gemini-4-neon",
        stream: false,
        system: "Main coding agent prompt",
        tools: [
          { name: "Alpha", description: "Tool A", input_schema: { type: "object", properties: {} } },
          { name: "Beta", description: "Tool B", input_schema: { type: "object", properties: {} } },
        ],
        messages: turn2Messages,
      }),
    })
    assert.equal(r2.status, 200)
    const m2 = await r2.json()
    const text2 = m2.content.find(b => b.type === "text")?.text || ""
    assert.match(text2, /effort=high/, "omitting effort on reused session must reset effort back to model default (high)")
    assert.match(text2, /tools=\[Alpha,Beta\]/, "updated tools must synchronize before second prompt runs")

    const logs = readJsonLines(logFile)
    const createdSessions = logs.filter(e => e.event === "session_new")
    assert.equal(createdSessions.length, 2, "expected 1 main session + 1 auxiliary title session")
    const mainSessionId = createdSessions[0].sessionId
    const auxSessionId = createdSessions[1].sessionId
    assert.notEqual(mainSessionId, auxSessionId)

    const mainPrompts = logs.filter(e => e.event === "session_prompt" && e.sessionId === mainSessionId)
    assert.equal(mainPrompts.length, 2, "Turn 1 and Turn 2 must execute on the same reused ACP session")
    assert.equal(mainPrompts[1].promptText, "Second question", "reused idle session must only send the new delta message")
  })

  it("bridges parallel MCP tool calls, delivers multimodal images & trailing user text, and synthesizes omitted tool_results without deadlocking", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    const headers = {
      "Content-Type": "application/json",
      "x-magpie-session": "sess-tools-1",
    }
    const tools = [
      { name: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "Grep", input_schema: { type: "object", properties: { pattern: { type: "string" } } } },
    ]

    const userMsg1 = { role: "user", content: "Run [TEST:PARALLEL_TOOLS]" }
    const r1 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-acp/gemini-4-neon",
        stream: false,
        tools,
        messages: [userMsg1],
      }),
    })
    assert.equal(r1.status, 200)
    const m1 = await r1.json()
    assert.equal(m1.stop_reason, "tool_use")
    const toolUses = m1.content.filter(b => b.type === "tool_use")
    assert.equal(toolUses.length, 2)
    const readCall = toolUses.find(t => t.name === "Read")
    assert.ok(readCall)

    // Deliberately provide ONLY Read's tool_result (with an embedded base64 PNG) + a trailing text block, omitting Grep's tool_result!
    const r2 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-acp/gemini-4-neon",
        stream: false,
        tools,
        messages: [
          userMsg1,
          { role: "assistant", content: m1.content },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: readCall.id,
                content: [
                  { type: "text", text: "png-loaded" },
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" },
                  },
                ],
              },
              {
                type: "text",
                text: "[extra-context-reminder]",
              },
            ],
          },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    const m2 = await r2.json()
    assert.equal(m2.stop_reason, "end_turn")
    const finalText = m2.content.find(b => b.type === "text")?.text || ""
    assert.match(finalText, /TOOLS_DONE image=true bError=true/)
    assert.match(finalText, /png-loaded/)
    assert.match(finalText, /\[extra-context-reminder\]/)
  })

  it("queues staggered parallel MCP tool calls arriving after the first tool_use batch already flushed", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    const headers = {
      "Content-Type": "application/json",
      "x-magpie-session": "sess-staggered-1",
    }
    const tools = [
      { name: "FirstTool", input_schema: { type: "object", properties: { step: { type: "integer" } } } },
      { name: "SecondTool", input_schema: { type: "object", properties: { step: { type: "integer" } } } },
    ]

    const msg0 = { role: "user", content: "Run [TEST:STAGGERED_TOOLS]" }
    const r1 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "gemini-4-neon", stream: false, tools, messages: [msg0] }),
    })
    const m1 = await r1.json()
    assert.equal(m1.stop_reason, "tool_use")
    const firstUse = m1.content.find(b => b.type === "tool_use")
    assert.equal(firstUse.name, "FirstTool")

    // Wait 80ms so SecondTool arrives while turn.sse is detached (waiting on FirstTool)
    await new Promise(r => setTimeout(r, 80))

    const historyAfter1 = [
      msg0,
      { role: "assistant", content: m1.content },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: firstUse.id, content: "first-ok" }],
      },
    ]
    const r2 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "gemini-4-neon", stream: false, tools, messages: historyAfter1 }),
    })
    const m2 = await r2.json()
    assert.equal(m2.stop_reason, "tool_use")
    const secondUse = m2.content.find(b => b.type === "tool_use")
    assert.equal(secondUse.name, "SecondTool")

    const historyAfter2 = [
      ...historyAfter1,
      { role: "assistant", content: m2.content },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: secondUse.id, content: "second-ok" }],
      },
    ]
    const r3 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "gemini-4-neon", stream: false, tools, messages: historyAfter2 }),
    })
    const m3 = await r3.json()
    assert.equal(m3.stop_reason, "end_turn")
    const finalText = m3.content.find(b => b.type === "text")?.text || ""
    assert.match(finalText, /STAGGERED_DONE r1=first-ok r2=second-ok/)
  })

  it("enforces bridge tool permission sandboxing and handles assistant prefill requests", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()

    // 1. Permission check
    const permResp = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-perm" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        tools: [
          { name: "AllowedTool", input_schema: { type: "object", properties: {} } },
        ],
        messages: [{ role: "user", content: "[TEST:PERMISSION_CHECK]" }],
      }),
    })
    const permMsg = await permResp.json()
    const permText = permMsg.content.find(b => b.type === "text")?.text || ""
    assert.match(permText, /PERM allowed=allow bash=deny/)

    // 2. Assistant prefill after an existing turn must fall back to replay with prefill instructions
    const r1 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-prefill" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "Return JSON object" }],
      }),
    })
    const m1 = await r1.json()
    const r2 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-prefill" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [
          { role: "user", content: "Return JSON object" },
          { role: "assistant", content: m1.content },
          { role: "user", content: "Now output raw JSON" },
          { role: "assistant", content: "{\"ok\":" },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    const m2 = await r2.json()
    const prefillEcho = m2.content.find(b => b.type === "text")?.text || ""
    assert.match(prefillEcho, /Continue the assistant response directly/)
  })

  it("propagates pre-stream HTTP error statuses/headers (401, 429 via rpc error.data, 400) and mid-stream SSE errors", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()

    // 401 Auth expired before stream start
    const r401 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-401" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "[TEST:ERROR_401]" }],
      }),
    })
    assert.equal(r401.status, 401)
    assert.equal(r401.headers.get("X-Magpie-Sign-In"), "expired")
    assert.equal(r401.headers.get("X-Magpie-No-Retry"), "true")
    const b401 = await r401.json()
    assert.equal(b401.error.type, "authentication_error")

    // 429 Quota error wrapped in JSON-RPC -32603 error.data
    const r429 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-429" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "[TEST:ERROR_429_RPC_DATA]" }],
      }),
    })
    assert.equal(r429.status, 429)
    const b429 = await r429.json()
    assert.equal(b429.error.type, "rate_limit_error")
    assert.match(b429.error.message, /RESOURCE_EXHAUSTED/)

    // 400 Invalid request
    const r400 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-400" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "[TEST:ERROR_400]" }],
      }),
    })
    assert.equal(r400.status, 400)
    assert.equal(r400.headers.get("X-Magpie-No-Retry"), "true")

    // Mid-stream 503 error (streaming SSE)
    const rMidStream = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-mid-sse" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "[TEST:ERROR_MID_STREAM]" }],
      }),
    })
    assert.equal(rMidStream.status, 200)
    const sseEvents = await readSseEvents(rMidStream)
    const errEvent = sseEvents.find(e => e.event === "error")
    assert.ok(errEvent, "mid-stream failure must emit SSE error event")
    assert.equal(errEvent.data.error.type, "overloaded_error")

    // Mid-stream 503 error (non-streaming JSON assembler maps overloaded_error -> 503)
    const rMidJson = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-mid-json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "[TEST:ERROR_MID_STREAM]" }],
      }),
    })
    assert.equal(rMidJson.status, 503)
  })

  it("cancels in-flight ACP prompts cleanly when the client AbortSignal fires", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    const ac = new AbortController()

    const resp = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-cancel" },
      signal: ac.signal,
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "[TEST:SLOW_CANCEL]" }],
      }),
    })
    assert.equal(resp.status, 200)
    const reader = resp.body.getReader()
    const firstChunk = await reader.read()
    assert.equal(firstChunk.done, false)

    // Abort client request
    ac.abort()
    while (true) {
      const next = await reader.read()
      if (next.done) break
    }

    await new Promise(r => setTimeout(r, 40))
    const logs = readJsonLines(logFile)
    assert.ok(logs.some(e => e.event === "session_cancel"), "aborting fetch must send session/cancel to opencode acp")
  })
})
