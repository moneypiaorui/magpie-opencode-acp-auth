import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pluginDefault, {
  conversationKey,
  OpencodeAcpBridgePlugin,
  PROVIDER_ID,
  PROVIDER_NAME,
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
  let prevAuthStderrFail
  let prevCatalogFail

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-bridge-test-"))
    logFile = path.join(tmpDir, "mock-acp.jsonl")
    cacheFile = path.join(tmpDir, "catalog-cache.json")
    prevBin = process.env.OPENCODE_ACP_BIN
    prevCache = process.env.OPENCODE_ACP_CATALOG_CACHE
    prevLog = process.env.MOCK_ACP_LOG
    prevSignedOut = process.env.MOCK_ACP_SIGNED_OUT
    prevAuthStderrFail = process.env.MOCK_ACP_AUTH_STDERR_FAIL
    prevCatalogFail = process.env.MOCK_ACP_CATALOG_FAIL

    process.env.OPENCODE_ACP_BIN = MOCK_CLI
    process.env.OPENCODE_ACP_CATALOG_CACHE = cacheFile
    process.env.MOCK_ACP_LOG = logFile
    delete process.env.MOCK_ACP_SIGNED_OUT
    delete process.env.MOCK_ACP_AUTH_STDERR_FAIL
    delete process.env.MOCK_ACP_CATALOG_FAIL
  })

  afterEach(async () => {
    await resetBridgeStateForTests()
    process.env.OPENCODE_ACP_BIN = MOCK_CLI
    delete process.env.MOCK_ACP_SIGNED_OUT
    delete process.env.MOCK_ACP_AUTH_STDERR_FAIL
    delete process.env.MOCK_ACP_CATALOG_FAIL
    if (fs.existsSync(logFile)) fs.unlinkSync(logFile)
    if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile)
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
    if (prevAuthStderrFail === undefined) delete process.env.MOCK_ACP_AUTH_STDERR_FAIL
    else process.env.MOCK_ACP_AUTH_STDERR_FAIL = prevAuthStderrFail
    if (prevCatalogFail === undefined) delete process.env.MOCK_ACP_CATALOG_FAIL
    else process.env.MOCK_ACP_CATALOG_FAIL = prevCatalogFail
    await removeDirSafe(tmpDir)
  })

  it("handles auth discovery, signed-out failure, model catalog refresh, config hook, and resolveModelSpec", async () => {
    assert.equal(pluginDefault.id, PROVIDER_ID)
    const plugin = await OpencodeAcpBridgePlugin()
    assert.equal(plugin.auth.provider, PROVIDER_ID)
    assert.equal(plugin.auth.cli.installed(), true)

    // Verify config() hook populates default provider metadata while preserving overrides
    const cfg = {}
    await plugin.config(cfg)
    assert.equal(cfg.provider[PROVIDER_ID].name, PROVIDER_NAME)
    assert.equal(cfg.provider[PROVIDER_ID].npm, "@ai-sdk/anthropic")
    const customCfg = { provider: { [PROVIDER_ID]: { name: "Custom Label", extra: 1 } } }
    await plugin.config(customCfg)
    assert.equal(customCfg.provider[PROVIDER_ID].name, "Custom Label")
    assert.equal(customCfg.provider[PROVIDER_ID].extra, 1)

    // Signed-out failure path
    process.env.MOCK_ACP_SIGNED_OUT = "1"
    const failedAuth = await plugin.auth.methods[0].authorize()
    assert.equal(failedAuth.method, "auto")
    const failedCb = await failedAuth.callback()
    assert.equal(failedCb.type, "failed")
    assert.match(failedCb.error, /not signed in/i)

    // Signed-out with explicit auth CLI stderr error
    process.env.MOCK_ACP_AUTH_STDERR_FAIL = "1"
    const stderrAuth = await plugin.auth.methods[0].authorize()
    const stderrCb = await stderrAuth.callback()
    assert.equal(stderrCb.type, "failed")
    assert.match(stderrCb.error, /keyring locked/)
    delete process.env.MOCK_ACP_AUTH_STDERR_FAIL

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
    assert.ok(models["gemini-3.5-flash-lite"])
    assert.ok(models["gemini-no-effort"])
    assert.equal(models["gpt-5"], undefined)
    assert.equal(models[Symbol.for("magpie.fellBack")], undefined)
    assert.deepEqual(Object.keys(models["gemini-4-neon"].variants), ["low", "medium", "high", "xhigh"])
    assert.deepEqual(Object.keys(models["gemini-4-carbon"].variants), ["low", "medium", "high"])
    assert.equal(models["gemini-no-effort"].variants, undefined)
    assert.equal(models["gemini-no-effort"].reasoning, undefined)

    const spec = resolveModelSpec(
      { models: [{ id: "gemini-4-neon", acpId: "google-ai-plan/gemini-4-neon" }] },
      "opencode-acp/gemini-4-neon-low[1m]",
    )
    assert.equal(spec.model.id, "gemini-4-neon")
    assert.equal(spec.suffixEffort, "low")

    // Unknown custom model ID synthesizes google-ai-plan/<id>, and empty ID falls back to catalog[0]
    const customSpec = resolveModelSpec(null, "opencode-acp/gemini-experimental")
    assert.equal(customSpec.model.id, "gemini-experimental")
    assert.equal(customSpec.model.acpId, "google-ai-plan/gemini-experimental")
    const emptySpec = resolveModelSpec(null, "")
    assert.equal(emptySpec.model.id, "gemini-4-hydrogen")
  })

  it("handles missing opencode CLI, catalog fallback markers, background warming(), and disk catalog cache reuse", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()

    // Isolate PATH + OPENCODE_ACP_BIN so findOpencodeCli() returns null if no global install in standard dirs,
    // or test catalog probe failure fallback directly via MOCK_ACP_CATALOG_FAIL
    process.env.MOCK_ACP_CATALOG_FAIL = "1"
    const fallbackModels = await plugin.provider.models({}, { refresh: false })
    assert.equal(fallbackModels[Symbol.for("magpie.fellBack")], true)
    assert.ok(fallbackModels["gemini-4-neon"])
    const warm = plugin.provider.warming()
    if (warm) await warm

    // Explicit refresh failure populates fellBackWhy with the error message
    await resetBridgeStateForTests()
    const refreshFailed = await plugin.provider.models({}, { refresh: true })
    assert.equal(refreshFailed[Symbol.for("magpie.fellBack")], true)
    assert.match(refreshFailed[Symbol.for("magpie.fellBackWhy")], /Catalog probe failed/)

    // Disk cache hit loads models without marking fellBack
    delete process.env.MOCK_ACP_CATALOG_FAIL
    await plugin.provider.models({}, { refresh: true })
    assert.equal(fs.existsSync(cacheFile), true)

    await resetBridgeStateForTests()
    process.env.MOCK_ACP_CATALOG_FAIL = "1"
    const fromDisk = await plugin.provider.models({}, { refresh: false })
    assert.equal(fromDisk[Symbol.for("magpie.fellBack")], undefined)
    assert.ok(fromDisk["gemini-3.5-flash-lite"])

    // Verify count_tokens still works regardless of catalog state
    const countResp = await client.fetch(new URL("http://opencode-acp.local/v1/messages/count-tokens"), {
      method: "POST",
      body: Buffer.from(JSON.stringify({ messages: [{ role: "user", content: "ping" }] })),
    })
    assert.equal(countResp.status, 200)
  })

  it("serves /v1/messages/count_tokens locally and validates malformed JSON / body / Request & tuple-header inputs", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()

    const bad = await client.fetch("http://opencode-acp.local/v1/messages/count_tokens", {
      method: "POST",
      body: JSON.stringify({ invalid: true }),
    })
    assert.equal(bad.status, 400)

    const badJsonCount = await client.fetch("http://opencode-acp.local/v1/messages/count_tokens", {
      method: "POST",
      body: "{corrupt",
    })
    assert.equal(badJsonCount.status, 400)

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

    // Invalid /v1/messages payloads -> 400
    const badMsgJson = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      body: "{bad-json",
    })
    assert.equal(badMsgJson.status, 400)

    const emptyMsgs = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [] }),
    })
    assert.equal(emptyMsgs.status, 400)

    // Request object input + tuple headers + Uint8Array body
    const reqObj = new Request("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: new Headers({ "x-magpie-session": "req-obj-sess" }),
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "From Request object" }],
      }),
    })
    const rReq = await client.fetch(reqObj, {
      headers: [["x-magpie-subagent", "sub-tuple"], ["x-magpie-effort", "medium"]],
    })
    assert.equal(rReq.status, 200)
    const mReq = await rReq.json()
    assert.match(mReq.content.find(b => b.type === "text")?.text || "", /effort=medium/)

    const rBytes = await client.fetch(new URL("http://opencode-acp.local/v1/messages"), {
      method: "POST",
      headers: { "x-magpie-session": "uint8-sess" },
      body: new TextEncoder().encode(
        JSON.stringify({
          model: "gemini-3.5-flash-lite",
          stream: false,
          thinking: { type: "disabled" },
          messages: [{ role: "user", content: "From Uint8Array" }],
        }),
      ),
    })
    assert.equal(rBytes.status, 200)
    const mBytes = await rBytes.json()
    assert.match(mBytes.content.find(b => b.type === "text")?.text || "", /effort=minimal/)
  })

  it("reuses idle sessions across turns, strips thinking in prefix matching, syncs updated tools, and resets default effort", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    await plugin.provider.models(undefined, { refresh: true })
    const client = await plugin.auth.loader()
    if (fs.existsSync(logFile)) fs.unlinkSync(logFile)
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
    const mainPrompts = logs.filter(e => e.event === "session_prompt" && e.sessionId === mainSessionId)
    assert.equal(mainPrompts.length, 2, "main session should have handled both turns without respawning")
  })

  it("bridges parallel MCP tool calls with multimodal tool_result blocks, error flags, and extra user context blocks", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    const headers = {
      "Content-Type": "application/json",
      "x-magpie-session": "sess-parallel-tools",
    }
    const tools = [
      { name: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "Grep", input_schema: { type: "object", properties: { pattern: { type: "string" } } } },
    ]

    const userMsg = { role: "user", content: "Please run [TEST:PARALLEL_TOOLS]" }
    const step1 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "gemini-4-neon", stream: false, tools, messages: [userMsg] }),
    })
    assert.equal(step1.status, 200)
    const msg1 = await step1.json()
    assert.equal(msg1.stop_reason, "tool_use")
    const toolUses = msg1.content.filter(b => b.type === "tool_use")
    assert.equal(toolUses.length, 2)
    const readCall = toolUses.find(t => t.name === "Read")
    const grepCall = toolUses.find(t => t.name === "Grep")
    assert.ok(readCall && grepCall)

    // Deliver multimodal image result for Read, error result for Grep, plus an extra user text block
    const step2 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        tools,
        messages: [
          userMsg,
          { role: "assistant", content: msg1.content },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: readCall.id,
                content: [
                  { type: "text", text: "png-loaded" },
                  { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
                ],
              },
              {
                type: "tool_result",
                tool_use_id: grepCall.id,
                is_error: true,
                content: "grep-failed",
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
    assert.equal(step2.status, 200)
    const msg2 = await step2.json()
    assert.equal(msg2.stop_reason, "end_turn")
    const finalText = msg2.content.find(b => b.type === "text")?.text || ""
    assert.match(finalText, /TOOLS_DONE image=true bError=true/)
    assert.match(finalText, /png-loaded/)
    assert.match(finalText, /\[extra-context-reminder\]/)
  })

  it("prevents MCP deadlocks when a client omits one of multiple parallel tool_result blocks and replaces stale waiting turns on fresh prompts", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    const tools = [
      { name: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "Grep", input_schema: { type: "object", properties: { pattern: { type: "string" } } } },
    ]

    // 1. Omitted parallel tool_result: deliver ONLY Read's tool_result and omit Grep's
    const headersOmit = { "x-magpie-session": "sess-omit-parallel" }
    const initMsg = { role: "user", content: "Run [TEST:PARALLEL_TOOLS]" }
    const r1 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: headersOmit,
      body: JSON.stringify({ model: "gemini-4-neon", stream: false, tools, messages: [initMsg] }),
    })
    const m1 = await r1.json()
    const readCall = m1.content.find(b => b.type === "tool_use" && b.name === "Read")
    assert.ok(readCall)

    const r2 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: headersOmit,
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        tools,
        messages: [
          initMsg,
          { role: "assistant", content: m1.content },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: readCall.id, content: "only-read-sent" }],
          },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    const m2 = await r2.json()
    const text2 = m2.content.find(b => b.type === "text")?.text || ""
    assert.match(text2, /bError=true/)
    assert.match(text2, /client did not return a tool_result/)

    // 2. Stale waiting tool_use turn replaced cleanly when user abandons tool call and sends a plain prompt
    const headersStale = { "x-magpie-session": "sess-stale-tool" }
    const s1 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: headersStale,
      body: JSON.stringify({ model: "gemini-4-neon", stream: false, tools, messages: [initMsg] }),
    })
    const sm1 = await s1.json()
    assert.equal(sm1.stop_reason, "tool_use")

    // Send a plain user message with the same first user message (same convKey) instead of tool_result
    const s2 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: headersStale,
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        tools,
        messages: [initMsg, { role: "assistant", content: "Aborted tools" }, { role: "user", content: "Plain follow-up" }],
      }),
    })
    assert.equal(s2.status, 200)
    const sm2 = await s2.json()
    assert.match(sm2.content.find(b => b.type === "text")?.text || "", /Plain follow-up/)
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

  it("enforces bridge tool permission sandboxing across naming/option variants and handles assistant prefill requests", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()

    // 1. Permission check across bridge_, bridge:, non-bridge bash, and empty options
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
    assert.match(permText, /PERM allowed=allow bash=deny colon=always empty=cancelled/)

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

  it("propagates pre-stream HTTP errors, opencode/retry notices, max_tokens stop_reason, and pre/mid-stream process crashes", async () => {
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

    // 429 enriched via session_info_update _meta["opencode/retry"]
    const rRetry = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-retry-meta" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "[TEST:RETRY_NOTICE_ERROR]" }],
      }),
    })
    assert.equal(rRetry.status, 429)
    const bRetry = await rRetry.json()
    assert.equal(bRetry.error.type, "rate_limit_error")
    assert.match(bRetry.error.message, /429 Too Many Requests/)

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

    // max_tokens stop_reason propagation
    const rMax = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-max-tok" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "[TEST:MAX_TOKENS]" }],
      }),
    })
    assert.equal(rMax.status, 200)
    const bMax = await rMax.json()
    assert.equal(bMax.stop_reason, "max_tokens")

    // Mid-stream 503 error (streaming SSE & non-streaming JSON)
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

    // Pre-stream child crash returns 502 with stderr detail and evicts dead session so next turn recovers
    const rCrashPre = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-crash-recover" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "[TEST:CRASH_PRE_STREAM]" }],
      }),
    })
    assert.equal(rCrashPre.status, 502)
    const bCrashPre = await rCrashPre.json()
    assert.match(bCrashPre.error.message, /Simulated fatal pre-stream crash/)

    const rRecovered = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-crash-recover" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [
          { role: "user", content: "[TEST:CRASH_PRE_STREAM]" },
          { role: "assistant", content: "retry" },
          { role: "user", content: "Healthy after crash" },
        ],
      }),
    })
    assert.equal(rRecovered.status, 200)

    // Mid-stream child crash emits SSE api_error event
    const rCrashMid = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "err-crash-mid" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "[TEST:CRASH_MID_STREAM]" }],
      }),
    })
    assert.equal(rCrashMid.status, 200)
    const crashMidEvents = await readSseEvents(rCrashMid)
    const crashErr = crashMidEvents.find(e => e.event === "error")
    assert.ok(crashErr)
    assert.equal(crashErr.data.error.type, "api_error")
    assert.match(crashErr.data.error.message, /Simulated mid-stream crash/)
  })

  it("rejects concurrent active streams on the same conversation with 503 busy and cancels cleanly on AbortSignal", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    const ac = new AbortController()
    const sharedFirstMsg = { role: "user", content: "[TEST:SLOW_CANCEL]" }

    const resp = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-cancel" },
      signal: ac.signal,
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [sharedFirstMsg],
      }),
    })
    assert.equal(resp.status, 200)
    const reader = resp.body.getReader()
    const firstChunk = await reader.read()
    assert.equal(firstChunk.done, false)

    // While resp stream is still open on the same convKey, a concurrent request must be rejected with 503 busy
    const busyResp = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-cancel" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [sharedFirstMsg, { role: "assistant", content: "..." }, { role: "user", content: "Concurrent!" }],
      }),
    })
    assert.equal(busyResp.status, 503)
    const busyBody = await busyResp.json()
    assert.equal(busyBody.error.code, "busy")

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

  it("caps sessionPool at MAX_POOL_SIZE (16) via LRU eviction without evicting warm reused sessions at capacity", async () => {
    const plugin = await OpencodeAcpBridgePlugin()
    const client = await plugin.auth.loader()
    // Wait for initial catalog warm probe to complete and reset log file before counting pool session lifecycle events
    await plugin.provider.models({}, { refresh: true })
    if (fs.existsSync(logFile)) fs.unlinkSync(logFile)

    // Populate pool to full capacity (16 distinct idle sessions)
    const firstReplies = new Map()
    for (let i = 0; i < 16; i++) {
      const resp = await client.fetch("http://opencode-acp.local/v1/messages", {
        method: "POST",
        headers: { "x-magpie-session": `pool-slot-${i}` },
        body: JSON.stringify({
          model: "gemini-4-neon",
          stream: false,
          messages: [{ role: "user", content: `Init slot ${i}` }],
        }),
      })
      assert.equal(resp.status, 200)
      firstReplies.set(i, await resp.json())
      // Ensure strictly increasing lastUsedAt timestamps across slots
      await new Promise(r => setTimeout(r, 4))
    }
    assert.equal(activeSessions.size, 16)

    // Reuse slot 0 while pool is at MAX_POOL_SIZE (16): must reuse in-place without evicting or spawning!
    const createdBeforeReuse = readJsonLines(logFile).filter(e => e.event === "session_new").length
    assert.equal(createdBeforeReuse, 16)

    const reuse0 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "pool-slot-0" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [
          { role: "user", content: "Init slot 0" },
          { role: "assistant", content: firstReplies.get(0).content },
          { role: "user", content: "Follow-up on slot 0 at full pool" },
        ],
      }),
    })
    assert.equal(reuse0.status, 200)
    assert.equal(activeSessions.size, 16)
    const createdAfterReuse = readJsonLines(logFile).filter(e => e.event === "session_new").length
    assert.equal(createdAfterReuse, 16, "reusing warm session at MAX_POOL_SIZE must not evict or respawn")

    // Now open a 17th session -> oldest idle session (slot 1, since slot 0 was just touched) is evicted
    const slot16 = await client.fetch("http://opencode-acp.local/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "pool-slot-16" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "Init slot 16" }],
      }),
    })
    assert.equal(slot16.status, 200)
    assert.equal(activeSessions.size, 16, "pool must remain capped at 16 active sessions")
    const logs = readJsonLines(logFile)
    assert.equal(logs.filter(e => e.event === "session_delete").length, 1, "exactly 1 LRU idle session should be evicted")
  })
})
