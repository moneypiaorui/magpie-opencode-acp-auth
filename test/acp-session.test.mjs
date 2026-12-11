import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { resetSessionLedgerForTests } from "../lib/session-ledger.mjs"
import {
  BridgeError,
  makeAnthropicSseController,
} from "../lib/anthropic.mjs"
import {
  activeSessions,
  classifyAcpError,
  OpencodeAcpSession,
  reapAllSessionsSync,
} from "../lib/acp-session.mjs"
import {
  collectSseResponse,
  MOCK_ACP_PATH,
  waitFor,
  withEnv,
} from "./helpers/test-utils.mjs"

function rawControlSend(port, payloadStr) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: "127.0.0.1", port })
    let out = ""
    socket.setEncoding("utf8")
    socket.on("connect", () => {
      socket.write(payloadStr)
    })
    socket.on("data", chunk => {
      out += chunk
    })
    socket.on("error", () => {
      resolve(out)
    })
    socket.on("close", () => {
      resolve(out)
    })
  })
}

describe("lib/acp-session.mjs unit & session lifecycle", () => {
  const previousStateDir = process.env.OPENCODE_ACP_STATE_DIR
  let stateDir
  before(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-acp-state-"))
    process.env.OPENCODE_ACP_STATE_DIR = stateDir
  })
  after(async () => {
    await resetSessionLedgerForTests()
    if (previousStateDir === undefined) delete process.env.OPENCODE_ACP_STATE_DIR
    else process.env.OPENCODE_ACP_STATE_DIR = previousStateDir
    fs.rmSync(stateDir, { recursive: true, force: true })
  })
  afterEach(async () => {
    for (const s of [...activeSessions]) {
      await s.stop()
    }
    assert.equal(activeSessions.size, 0)
  })

  it("classifies ACP errors accurately into BridgeError HTTP status codes and retry headers", () => {
    const existing = new BridgeError(418, "teapot", "teapot_code")
    assert.equal(classifyAcpError(existing), existing)

    const empty = classifyAcpError("")
    assert.equal(empty.statusCode, 502)
    assert.equal(empty.code, "acp_error")

    for (const msg of [
      "not logged in",
      "Authentication required",
      "OAuth invalid_grant",
      "expired token",
      "Please sign in first",
    ]) {
      const err = classifyAcpError(msg)
      assert.equal(err.statusCode, 401, `expected 401 for: ${msg}`)
      assert.equal(err.code, "auth_expired")
      assert.equal(err.noRetry, false)
      assert.equal(err.headers["X-Magpie-Sign-In"], "expired")
    }

    for (const msg of ["Account is disabled", "PERMISSION_DENIED: forbidden", "region not supported"]) {
      const err = classifyAcpError(msg)
      assert.equal(err.statusCode, 403, `expected 403 for: ${msg}`)
      assert.equal(err.code, "permission_error")
      assert.equal(err.noRetry, false)
    }

    for (const msg of ["RESOURCE_EXHAUSTED", "HTTP 429", "Too Many Requests", "quota exceeded"]) {
      const err = classifyAcpError(msg)
      assert.equal(err.statusCode, 429, `expected 429 for: ${msg}`)
      assert.equal(err.code, "rate_limit_error")
      assert.equal(err.noRetry, false)
    }
    assert.equal(classifyAcpError("429 Too Many Requests: retry-after: 45").retryAfter, 45)
    assert.equal(classifyAcpError("quota exhausted, resets after 2m").retryAfter, 120)
    assert.equal(classifyAcpError("quota exhausted, resets in 1h").retryAfter, 3600)
    assert.equal(classifyAcpError("quota exhausted, resets after 15s").retryAfter, 15)

    for (const msg of ["server overloaded", "503 Service Unavailable", "HTTP 529", "at capacity"]) {
      const err = classifyAcpError(msg)
      assert.equal(err.statusCode, 503, `expected 503 for: ${msg}`)
      assert.equal(err.code, "overloaded_error")
    }

    for (const msg of ["INVALID_ARGUMENT: bad field", "prompt is too long", "context length exceeded"]) {
      const err = classifyAcpError(msg)
      assert.equal(err.statusCode, 400, `expected 400 for: ${msg}`)
      assert.equal(err.code, "invalid_request_error")
      assert.equal(err.noRetry, true)
    }

    const fallback = classifyAcpError(new Error("unexpected socket hangup"))
    assert.equal(fallback.statusCode, 502)
    assert.equal(fallback.code, "acp_error")
  })

  it("handles missing sessionId on startup and synchronously reaps active sessions via reapAllSessionsSync", async () => {
    await withEnv({ MOCK_ACP_NO_SESSION_ID: "1" }, async () => {
      const badSession = new OpencodeAcpSession({
        cliPath: MOCK_ACP_PATH,
        convKey: "missing-sess-id",
        workDir: "",
        instructions: "",
      })
      await assert.rejects(() => badSession.start(), /did not return a sessionId/)
      await badSession.stop()
      // Second stop() call is an idempotent no-op
      await badSession.stop()
    })

    const s1 = new OpencodeAcpSession({
      cliPath: MOCK_ACP_PATH,
      convKey: "reap-1",
      workDir: "",
      instructions: "Reap test 1",
    })
    const s2 = new OpencodeAcpSession({
      cliPath: MOCK_ACP_PATH,
      convKey: "reap-2",
      workDir: "",
      instructions: "Reap test 2",
    })
    await Promise.all([s1.start(), s2.start()])
    const dir1 = s1.workspaceDir
    const dir2 = s2.workspaceDir
    assert.equal(fs.existsSync(dir1), true)
    assert.equal(fs.existsSync(dir2), true)
    assert.equal(activeSessions.size, 2)

    reapAllSessionsSync()
    assert.equal(activeSessions.size, 0)
    assert.equal(fs.existsSync(dir1), false)
    assert.equal(fs.existsSync(dir2), false)

    // Calling stopSync again after reaping is safe
    s1.stopSync()
  })

  it("enforces localhost TCP control server authentication, malformed/unknown command rejection, and updateTools synchronization", async () => {
    const session = new OpencodeAcpSession({
      cliPath: MOCK_ACP_PATH,
      convKey: "ctrl-sec",
      workDir: "",
      instructions: "",
      tools: [{ name: "InitialTool", description: "Init", inputSchema: { type: "object", properties: {} } }],
    })
    await session.start()
    assert.equal(session.mcpEnabled, true)
    assert.ok(session.controlPort > 0)

    // 1. Malformed JSON -> destroyed with no data
    const malformedOut = await rawControlSend(session.controlPort, "{not-json\n")
    assert.equal(malformedOut, "")

    // 2. Forged token -> destroyed with no data
    const unauthorizedOut = await rawControlSend(
      session.controlPort,
      JSON.stringify({ token: "wrong-token", kind: "list" }) + "\n",
    )
    assert.equal(unauthorizedOut, "")

    // 3. Unknown request kind -> destroyed with no data
    const unknownKindOut = await rawControlSend(
      session.controlPort,
      JSON.stringify({ token: session.controlToken, kind: "bogus" }) + "\n",
    )
    assert.equal(unknownKindOut, "")

    // 4. Valid list -> returns current tools
    const listOut = await rawControlSend(
      session.controlPort,
      JSON.stringify({ token: session.controlToken, kind: "list" }) + "\n",
    )
    const parsedList = JSON.parse(listOut.trim())
    assert.deepEqual(parsedList.result.tools.map(t => t.name), ["InitialTool"])

    // 5. Valid tool call when no turn is active -> -32000 No active turn
    const noTurnCallOut = await rawControlSend(
      session.controlPort,
      JSON.stringify({ token: session.controlToken, kind: "call", name: "InitialTool", arguments: {} }) + "\n",
    )
    const parsedCall = JSON.parse(noTurnCallOut.trim())
    assert.equal(parsedCall.error.code, -32000)
    assert.match(parsedCall.error.message, /No active turn/)

    // 6. updateTools returns false when tools have not changed
    const unchanged = await session.updateTools([
      { name: "InitialTool", description: "Init", inputSchema: { type: "object", properties: {} } },
    ])
    assert.equal(unchanged, false)

    // 7. updateTools with an unresponsive passive watcher still resolves cleanly after waitMs timeout
    // Close existing MCP watchers by simulating a passive watch socket after clearing watchSockets
    for (const s of [...session.watchSockets]) s.destroy()
    await waitFor(() => session.watchSockets.size === 0, { label: "clear watch sockets" })

    const passiveWatcher = net.createConnection({ host: "127.0.0.1", port: session.controlPort })
    let watchNotice = ""
    passiveWatcher.setEncoding("utf8")
    passiveWatcher.on("data", chunk => { watchNotice += chunk })
    await new Promise(resolve => passiveWatcher.once("connect", resolve))
    passiveWatcher.write(JSON.stringify({ token: session.controlToken, kind: "watch" }) + "\n")
    await waitFor(() => session.watchSockets.size === 1, { label: "passive watch registered" })

    const changed = await session.updateTools(
      [{ name: "UpdatedTool", description: "New", inputSchema: { type: "object", properties: {} } }],
      { waitMs: 50 },
    )
    assert.equal(changed, true)
    assert.match(watchNotice, /tools_changed/)
    passiveWatcher.destroy()
  })

  it("configures model and effort across minimal, low, empty efforts, and defaultEffort resets", async () => {
    const session = new OpencodeAcpSession({
      cliPath: MOCK_ACP_PATH,
      convKey: "cfg-efforts",
      workDir: "",
      instructions: "",
    })
    await session.start()
    assert.equal(session.mcpEnabled, false)
    assert.equal(session.controlPort, 0)
    assert.equal(session.controlServer, null)
    assert.equal(await session.updateTools([]), false)
    await assert.rejects(
      () => session.updateTools([{ name: "LateTool", inputSchema: { type: "object", properties: {} } }]),
      /without MCP tools support/i,
    )

    // Flash-lite supports minimal -> thinkingEnabled: false picks "minimal"
    await session.configureModelAndEffort("gemini-3.5-flash-lite", { thinkingEnabled: false, effort: null })
    assert.equal(session.currentModel, "google-ai-plan/gemini-3.5-flash-lite")
    assert.equal(session.currentEffort, "minimal")

    // Carbon supports [low, medium, high] (no minimal) -> thinkingEnabled: false picks "low"
    await session.configureModelAndEffort("google-ai-plan/gemini-4-carbon", { thinkingEnabled: false, effort: null })
    assert.equal(session.currentModel, "google-ai-plan/gemini-4-carbon")
    assert.equal(session.currentEffort, "low")

    // Explicit xhigh on Carbon clamps to closest supported effort ("high")
    await session.configureModelAndEffort("gemini-4-carbon", { thinkingEnabled: true, effort: "xhigh" })
    assert.equal(session.currentEffort, "high")

    // Set explicit "low", then omit effort -> resets back to defaultEffort ("high")
    await session.configureModelAndEffort("gemini-4-carbon", { thinkingEnabled: true, effort: "low" })
    assert.equal(session.currentEffort, "low")
    await session.configureModelAndEffort("gemini-4-carbon", { thinkingEnabled: true, effort: null })
    assert.equal(session.currentEffort, "high")

    // Model with no effort options at all
    await session.configureModelAndEffort("gemini-no-effort", { thinkingEnabled: true, effort: "high" })
    assert.equal(session.currentModel, "google-ai-plan/gemini-no-effort")
    assert.deepEqual(session.supportedEfforts(), [])
  })

  it("maintains clean expectedMessages hygiene across empty state, unknown client RPCs, pre-aborted signals, failed turns, and mid-turn stop()", async () => {
    const session = new OpencodeAcpSession({
      cliPath: MOCK_ACP_PATH,
      convKey: "turn-hygiene",
      workDir: "",
      instructions: "",
    })
    await session.start()

    // Fresh session with empty expectedMessages must NOT match an empty history array
    assert.equal(session.matchesIdlePrefix([]), false)
    assert.equal(session.matchesWaitingToolResults([]), false)

    // 1. Unknown client->bridge JSON-RPC request receives -32601 and completes turn cleanly
    const baseMsgs1 = [{ role: "user", content: "[TEST:UNKNOWN_CLIENT_RPC]" }]
    const sse1 = makeAnthropicSseController({
      model: "gemini-4-neon",
      inputTokens: 10,
      onFirstEvent: () => session.notifyStreamStarted(turn1),
    })
    const turn1 = session.startTurn([{ type: "text", text: "[TEST:UNKNOWN_CLIENT_RPC]" }], baseMsgs1, sse1)
    const ready1 = await turn1.stepReady
    assert.equal(ready1.ok, true)
    const parsed1 = await collectSseResponse(new Response(sse1.stream))
    assert.match(parsed1.text, /CLIENT_RPC_ERR code=-32601/)
    assert.equal(session.expectedMessages.length, 2)

    // Matching history now succeeds
    const validHistory = [
      ...baseMsgs1,
      { role: "assistant", content: [{ type: "text", text: parsed1.text }] },
    ]
    assert.equal(session.matchesIdlePrefix(validHistory), true)

    // 2. Failed turn resets expectedMessages to [] so dirty session cannot be falsely reused
    const sseErr = makeAnthropicSseController({
      model: "gemini-4-neon",
      inputTokens: 10,
      onFirstEvent: () => session.notifyStreamStarted(turnErr),
    })
    const turnErr = session.startTurn([{ type: "text", text: "[TEST:ERROR_400]" }], validHistory, sseErr)
    const readyErr = await turnErr.stepReady
    assert.equal(readyErr.ok, false)
    assert.equal(readyErr.error.statusCode, 400)
    assert.deepEqual(session.expectedMessages, [])
    assert.equal(session.matchesIdlePrefix([]), false)
    assert.equal(session.matchesIdlePrefix(validHistory), false)

    // 3. Pre-aborted AbortSignal cancels turn immediately
    const preAborted = new AbortController()
    preAborted.abort()
    const sseAbort = makeAnthropicSseController({
      model: "gemini-4-neon",
      inputTokens: 10,
    })
    const turnAbort = session.startTurn(
      [{ type: "text", text: "[TEST:SLOW_HOLD]" }],
      [{ role: "user", content: "hold" }],
      sseAbort,
      { signal: preAborted.signal },
    )
    await turnAbort.stepReady
    await waitFor(() => session.turn === null, { label: "pre-aborted turn cleared" })
    assert.deepEqual(session.expectedMessages, [])

    // 4. Calling session.stop() while a streaming turn is actively in flight emits overloaded_error and cleans up
    const sseStop = makeAnthropicSseController({
      model: "gemini-4-neon",
      inputTokens: 10,
      onFirstEvent: () => session.notifyStreamStarted(turnStop),
    })
    const turnStop = session.startTurn(
      [{ type: "text", text: "[TEST:SLOW_HOLD]" }],
      [{ role: "user", content: "[TEST:SLOW_HOLD]" }],
      sseStop,
    )
    const readyStop = await turnStop.stepReady
    assert.equal(readyStop.ok, true)
    await session.stop()
    const parsedStop = await collectSseResponse(new Response(sseStop.stream))
    assert.equal(parsedStop.errors[0]?.type, "overloaded_error")
    assert.match(parsedStop.errors[0]?.message || "", /Session closed/)
  })

  it("invalidates a cancelled session while keeping a responsive child alive", async () => {
    const proc = new OpencodeAcpSession({ cliPath: MOCK_ACP_PATH, convKey: "cancel-contract" })
    await proc.start()
    const sse = makeAnthropicSseController({ model: "gemini-4-neon" })
    const turn = proc.startTurn([{ type: "text", text: "[TEST:SLOW_CANCEL]" }], [{ role: "user", content: "slow" }], sse)
    await turn.stepReady
    const cancelled = proc.cancelTurn(turn)
    assert.equal(turn.cancelRequested, true)
    assert.equal(proc.historyInvalid, true)
    assert.deepEqual(proc.expectedMessages, [])
    await cancelled
    assert.equal(proc.turn, null)
    assert.equal(proc.dead, false)
    assert.equal(turn.done, true)
    assert.equal(sse.isClosed(), true)
    assert.equal(proc.matchesIdlePrefix([]), false)
  })

  it("stops a child that acknowledges cancel without settling the prompt", async () => {
    await withEnv({ MOCK_ACP_WEDGED_CANCEL: "1" }, async () => {
      const proc = new OpencodeAcpSession({ cliPath: MOCK_ACP_PATH, convKey: "wedged-cancel" })
      await proc.start()
      const sse = makeAnthropicSseController({ model: "gemini-4-neon" })
      const turn = proc.startTurn([{ type: "text", text: "[TEST:SLOW_CANCEL]" }], [{ role: "user", content: "slow" }], sse)
      await turn.stepReady
      await proc.cancelTurn(turn)
      assert.equal(proc.dead, true)
      assert.equal(proc.turn, null)
      assert.equal(proc.historyInvalid, true)
      assert.equal(activeSessions.has(proc), false)
    })
  })

  it("batches Windows process-tree cleanup before releasing isolated workspaces", () => {
    const first = new OpencodeAcpSession({ cliPath: MOCK_ACP_PATH, convKey: "reap-first" })
    const second = new OpencodeAcpSession({ cliPath: MOCK_ACP_PATH, convKey: "reap-second" })
    const calls = []
    const dirs = [first, second].map((proc, index) => {
      proc.child = { pid: 12340 + index }
      proc.workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-win-reap-"))
      return proc.workspaceDir
    })
    reapAllSessionsSync({
      platform: "win32",
      spawn(file, args) {
        assert.ok(dirs.every((dir) => fs.existsSync(dir)))
        calls.push([file, args])
      },
    })
    assert.deepEqual(calls, [["taskkill", ["/T", "/F", "/PID", "12340", "/PID", "12341"]]])
    assert.ok(dirs.every((dir) => !fs.existsSync(dir)))
    assert.equal(activeSessions.size, 0)
  })

})
