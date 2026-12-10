import { spawn } from "node:child_process"
import fs from "node:fs"

const args = process.argv.slice(2)
const logFile = process.env.MOCK_ACP_LOG || ""

function recordLog(entry) {
  if (!logFile) return
  try {
    fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), pid: process.pid, ...entry }) + "\n")
  } catch {}
}

if (args[0] === "auth" && args[1] === "list") {
  if (process.env.MOCK_ACP_SIGNED_OUT === "1") {
    process.stdout.write("┌  Credentials\n│  No credentials stored\n└\n")
    process.exit(0)
  }
  process.stdout.write("┌  Credentials\n│  ●  Google AI Plan (test-user@example.com) oauth stored\n└\n")
  process.exit(0)
}

if (args[0] !== "acp") {
  process.stderr.write(`Unknown command: ${args.join(" ")}\n`)
  process.exit(1)
}

const MODELS = [
  { value: "google-ai-plan/gemini-4-neon", name: "Google AI Plan / Gemini 4 Neon" },
  { value: "google-ai-plan/gemini-4-carbon", name: "Google AI Plan / Gemini 4 Carbon" },
]

function effortOptionsFor(modelValue, currentValue = "high") {
  const opts = modelValue.endsWith("gemini-4-carbon")
    ? [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ]
    : [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" },
      ]
  return {
    id: "effort",
    category: "thought_level",
    currentValue,
    options: opts,
  }
}

let currentModel = "google-ai-plan/gemini-4-neon"
let currentEffort = "high"
let sessionCount = 0
let mcpChild = null
let mcpSeq = 1
const mcpWaiters = new Map()
let mcpBuf = ""
let latestTools = []
let cancelWaiter = null

function sendAcp(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n")
}

function mcpRpc(method, params = {}) {
  if (!mcpChild) return Promise.reject(new Error("MCP server not started"))
  const id = mcpSeq++
  return new Promise((resolve, reject) => {
    mcpWaiters.set(id, { resolve, reject })
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  })
}

async function refreshMcpTools() {
  if (!mcpChild) return []
  const res = await mcpRpc("tools/list", {})
  latestTools = Array.isArray(res?.tools) ? res.tools : []
  recordLog({ event: "mcp_tools_list", tools: latestTools.map(t => t.name) })
  return latestTools
}

async function startMcpServer(serverSpec) {
  if (!serverSpec) return
  const env = { ...process.env }
  for (const item of serverSpec.env || []) {
    env[item.name] = item.value
  }
  mcpChild = spawn(serverSpec.command, serverSpec.args || [], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  mcpChild.stdout.on("data", chunk => {
    mcpBuf += chunk.toString("utf8")
    let nl
    while ((nl = mcpBuf.indexOf("\n")) >= 0) {
      const line = mcpBuf.slice(0, nl).trim()
      mcpBuf = mcpBuf.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (Object.hasOwn(msg, "id") && !msg.method) {
        const w = mcpWaiters.get(msg.id)
        if (!w) continue
        mcpWaiters.delete(msg.id)
        if (msg.error) w.reject(new Error(msg.error.message || "MCP error"))
        else w.resolve(msg.result)
      } else if (msg.method === "notifications/tools/list_changed") {
        recordLog({ event: "mcp_tools_list_changed" })
        void refreshMcpTools()
      }
    }
  })
  await mcpRpc("initialize", { protocolVersion: "2025-11-25" })
  mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
  await refreshMcpTools()
}

function stopMcpServer() {
  if (!mcpChild) return
  try { mcpChild.stdin.end() } catch {}
  try { mcpChild.kill() } catch {}
  mcpChild = null
}

function sendThought(sessionId, text) {
  sendAcp({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text },
      },
    },
  })
}

function sendText(sessionId, text) {
  sendAcp({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  })
}

async function handlePrompt(id, params) {
  const sessionId = params.sessionId
  const parts = Array.isArray(params.prompt) ? params.prompt : []
  const promptText = parts.map(p => (p.type === "text" ? p.text : `[${p.type}:${p.mimeType || ""}]`)).join("\n")
  recordLog({
    event: "session_prompt",
    sessionId,
    model: currentModel,
    effort: currentEffort,
    promptText,
    tools: latestTools.map(t => t.name),
  })

  if (promptText.includes("[TEST:ERROR_401]")) {
    sendAcp({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: "Authentication required: not logged in to Google AI plan" },
    })
    return
  }

  if (promptText.includes("[TEST:ERROR_429_RPC_DATA]")) {
    sendAcp({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: "Internal error",
        data: { message: "RESOURCE_EXHAUSTED: quota exceeded for model" },
      },
    })
    return
  }

  if (promptText.includes("[TEST:ERROR_400]")) {
    sendAcp({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32602,
        message: "INVALID_ARGUMENT: context length exceeded",
      },
    })
    return
  }

  if (promptText.includes("[TEST:ERROR_MID_STREAM]")) {
    sendText(sessionId, "Partial stream before failure...")
    await new Promise(r => setTimeout(r, 20))
    sendAcp({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: "Service unavailable: 503 overloaded" },
    })
    return
  }

  if (promptText.includes("[TEST:SLOW_CANCEL]")) {
    sendText(sessionId, "Starting long task...")
    await new Promise(resolve => {
      cancelWaiter = resolve
    })
    sendAcp({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "cancelled" },
    })
    return
  }

  if (promptText.includes("[TEST:PARALLEL_TOOLS]")) {
    sendThought(sessionId, "Planning parallel tool calls.")
    sendText(sessionId, "Reading two items.")
    const [resA, resB] = await Promise.all([
      mcpRpc("tools/call", { name: "Read", arguments: { path: "a.png" } }),
      mcpRpc("tools/call", { name: "Grep", arguments: { pattern: "foo" } }),
    ])
    recordLog({ event: "parallel_tool_results", resA, resB })
    const hasImage = Array.isArray(resA?.content) && resA.content.some(c => c.type === "image")
    const combinedText = [
      ...(resA?.content || []).filter(c => c.type === "text").map(c => c.text),
      ...(resB?.content || []).filter(c => c.type === "text").map(c => c.text),
    ].join(" | ")
    sendText(sessionId, `TOOLS_DONE image=${hasImage} bError=${!!resB?.isError} text=${combinedText}`)
    sendAcp({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 120, outputTokens: 45 },
      },
    })
    return
  }

  if (promptText.includes("[TEST:STAGGERED_TOOLS]")) {
    sendText(sessionId, "Calling staggered tools.")
    const p1 = mcpRpc("tools/call", { name: "FirstTool", arguments: { step: 1 } })
    // Wait > TOOL_BATCH_WINDOW_MS (30ms) so FirstTool flushes and turn.sse becomes null
    await new Promise(r => setTimeout(r, 70))
    const p2 = mcpRpc("tools/call", { name: "SecondTool", arguments: { step: 2 } })
    const [r1, r2] = await Promise.all([p1, p2])
    const t1 = r1?.content?.[0]?.text || ""
    const t2 = r2?.content?.[0]?.text || ""
    sendText(sessionId, `STAGGERED_DONE r1=${t1} r2=${t2}`)
    sendAcp({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn" },
    })
    return
  }

  if (promptText.includes("[TEST:PERMISSION_CHECK]")) {
    // Verify bridge approves bridge_AllowedTool and rejects bash
    const permBridgeId = 9001
    const permBashId = 9002
    const permWaiters = new Map()
    globalThis.__permWaiters = permWaiters
    const askPerm = (permId, toolName) =>
      new Promise(resolve => {
        permWaiters.set(permId, resolve)
        sendAcp({
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { name: toolName },
            options: [
              { optionId: "allow", kind: "allow_once" },
              { optionId: "deny", kind: "reject_once" },
            ],
          },
        })
      })
    const [rAllowed, rBash] = await Promise.all([
      askPerm(permBridgeId, "bridge_AllowedTool"),
      askPerm(permBashId, "bash"),
    ])
    sendText(
      sessionId,
      `PERM allowed=${rAllowed?.outcome?.optionId} bash=${rBash?.outcome?.optionId}`,
    )
    sendAcp({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
    return
  }

  // Default simple response echoing model, effort, tools, and prompt
  sendThought(sessionId, `Thinking on ${currentModel} at ${currentEffort}.`)
  sendText(
    sessionId,
    `ECHO model=${currentModel} effort=${currentEffort} tools=[${latestTools.map(t => t.name).join(",")}] prompt=${promptText}`,
  )
  sendAcp({
    jsonrpc: "2.0",
    id,
    result: {
      stopReason: "end_turn",
      usage: { inputTokens: 30, outputTokens: 15 },
    },
  })
}

async function handleAcpMessage(msg) {
  if (Object.hasOwn(msg, "id") && !msg.method && globalThis.__permWaiters?.has(msg.id)) {
    const resolve = globalThis.__permWaiters.get(msg.id)
    globalThis.__permWaiters.delete(msg.id)
    resolve(msg.result)
    return
  }

  switch (msg.method) {
    case "initialize":
      sendAcp({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          serverInfo: { name: "mock-opencode-acp", version: "2.5.1" },
        },
      })
      return
    case "session/new": {
      if (process.env.MOCK_ACP_SIGNED_OUT === "1") {
        sendAcp({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "sess_signed_out",
            configOptions: [],
          },
        })
        return
      }
      sessionCount++
      const sessionId = `sess_mock_${process.pid}_${sessionCount}`
      recordLog({ event: "session_new", sessionId, cwd: msg.params?.cwd })
      if (Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers[0]) {
        await startMcpServer(msg.params.mcpServers[0])
      }
      sendAcp({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            {
              id: "model",
              currentValue: currentModel,
              options: MODELS,
            },
            effortOptionsFor(currentModel, currentEffort),
          ],
        },
      })
      return
    }
    case "session/set_config_option": {
      const { configId, value } = msg.params || {}
      if (configId === "model") {
        currentModel = value
        currentEffort = "high"
      } else if (configId === "effort") {
        currentEffort = value
      }
      recordLog({ event: "set_config_option", configId, value, currentModel, currentEffort })
      sendAcp({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: [
            {
              id: "model",
              currentValue: currentModel,
              options: MODELS,
            },
            effortOptionsFor(currentModel, currentEffort),
          ],
        },
      })
      return
    }
    case "session/prompt":
      void handlePrompt(msg.id, msg.params || {})
      return
    case "session/cancel":
      recordLog({ event: "session_cancel", sessionId: msg.params?.sessionId })
      if (cancelWaiter) {
        const w = cancelWaiter
        cancelWaiter = null
        w()
      }
      sendAcp({ jsonrpc: "2.0", id: msg.id, result: {} })
      return
    case "session/delete":
      recordLog({ event: "session_delete", sessionId: msg.params?.sessionId })
      stopMcpServer()
      sendAcp({ jsonrpc: "2.0", id: msg.id, result: {} })
      return
    default:
      if (Object.hasOwn(msg, "id")) {
        sendAcp({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unknown method ${msg.method}` },
        })
      }
  }
}

let inBuf = ""
process.stdin.on("data", chunk => {
  inBuf += chunk.toString("utf8")
  let nl
  while ((nl = inBuf.indexOf("\n")) >= 0) {
    const line = inBuf.slice(0, nl).trim()
    inBuf = inBuf.slice(nl + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    void handleAcpMessage(msg)
  }
})

process.stdin.on("close", () => {
  stopMcpServer()
  process.exit(0)
})
