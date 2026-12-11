import { spawnSync } from "node:child_process"
import { forgetMadeSession, recordMadeSession, scheduleOrphanPrune, windowsTreeKill } from "./session-ledger.mjs"
import { historyRows, lastAssistantCalls, latestAssistantRunStart, matchesHistory, sameHistory } from "./history.mjs"
import { randomUUID } from "node:crypto"
import net from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { accountKeyOf, currentAccount, currentAccountEnv } from "./accounts.mjs"
import {
  anthropicErrorType,
  BridgeError,
  closestEffort,
  toolResultToMcpContent,
} from "./anthropic.mjs"
import {
  createIsolatedWorkspace,
  deleteOrphanSession,
  formatRpcError,
  GOOGLE_PLAN_PREFIX,
  killProcessTree,
  killProcessTreeSync,
  removeDirSafe,
  removeDirSyncSafe,
  spawnOpencode,
} from "./opencode-cli.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MCP_SERVER_PATH = path.resolve(__dirname, "..", "mcp-server.mjs")

const TOOL_BATCH_WINDOW_MS = 30
const RPC_TIMEOUT_MS = 30_000
const PROMPT_IDLE_WAIT_MS = 5000

export const activeSessions = new Set()

function parseRetryAfterSeconds(text) {
  const secMatch = /\bretry[- ]after[:\s]+(\d+)\b/i.exec(text)
  if (secMatch) {
    const sec = Number.parseInt(secMatch[1], 10)
    if (Number.isFinite(sec) && sec > 0) return sec
  }
  const resetMatch = /\breset(?:s)?\s+(?:after|in)\s+(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text)
  if (resetMatch) {
    const value = Number.parseInt(resetMatch[1], 10)
    const unit = resetMatch[2].toLowerCase()
    if (Number.isFinite(value) && value > 0) {
      if (unit.startsWith("h")) return value * 3600
      if (unit.startsWith("m")) return value * 60
      return value
    }
  }
  return undefined
}

export function classifyAcpError(detail) {
  if (detail instanceof BridgeError) return detail
  const text = String(detail?.message ?? detail ?? "").trim()
  if (!text) return new BridgeError(502, "opencode acp failed without details", "acp_error")
  if (/\b(?:not (?:logged|signed) in|authentication required|unauthorized|unauthenticated|invalid_grant|expired token|please (?:log|sign) in)\b/i.test(text)) {
    return new BridgeError(
      401,
      `opencode Google AI plan is not signed in (${text}). Run \`opencode auth login\` or sign in again.`,
      "auth_expired",
      { noRetry: false, headers: { "X-Magpie-Sign-In": "expired" } },
    )
  }
  if (/\b(?:account(?: is)? disabled|permission_denied|forbidden|not eligible|ineligible|region not supported|location is not supported)\b/i.test(text)) {
    return new BridgeError(403, `opencode-acp: ${text}`, "permission_error", { noRetry: false })
  }
  if (/\b(?:quota|rate[_ ]limit|too many requests|exhausted|429|resource_exhausted)\b/i.test(text)) {
    const retryAfter = parseRetryAfterSeconds(text)
    return new BridgeError(429, `opencode-acp: ${text}`, "rate_limit_error", {
      noRetry: false,
      ...(retryAfter ? { retryAfter } : {}),
    })
  }
  if (/\b(?:overloaded|service unavailable|503|529|capacity)\b/i.test(text)) {
    return new BridgeError(503, `opencode-acp: ${text}`, "overloaded_error", { noRetry: false })
  }
  if (/\b(?:invalid_argument|invalid request|bad request|prompt is too long|context length exceeded|exceeds maximum)\b/i.test(text)) {
    return new BridgeError(400, `opencode-acp: ${text}`, "invalid_request_error", { noRetry: true })
  }
  return new BridgeError(502, `opencode-acp: ${text}`, "acp_error", { noRetry: false })
}

export class OpencodeAcpSession {
  constructor({ cliPath, convKey, workDir, instructions, tools = [], enableMcp } = {}) {
    this.id = randomUUID()
    this.cliPath = cliPath
    this.convKey = convKey
    this.workDir = workDir || ""
    this.instructions = instructions || ""
    this.tools = tools
    this.mcpEnabled = typeof enableMcp === "boolean" ? enableMcp : this.tools.length > 0
    const activeAccount = currentAccount()
    this.accountKey = accountKeyOf(activeAccount)
    this.ledgerEntry = { profileId: activeAccount?.profileId, accountDir: activeAccount?.dir }
    this.accountEnv = activeAccount?.dir ? currentAccountEnv(process.env) : undefined

    this.workspaceDir = null
    this.child = null
    this.sessionId = null
    this.configOptions = []
    this.currentModel = null
    this.currentEffort = null
    this.defaultEffort = null

    this.controlServer = null
    this.controlPort = 0
    this.controlToken = randomUUID()
    this.watchSockets = new Set()
    this.listWaiters = new Set()

    this.rpcSeq = 1
    this.rpcWaiters = new Map()
    this.stdoutBuffer = ""
    this.stderrChunks = []
    this.lastRetryNotice = ""

    this.turn = null
    this.expectedMessages = []
    this.historyInvalid = false
    this.dead = false
    this.stopping = false
    this.stopPromise = null
    this.lastUsedAt = Date.now()

    activeSessions.add(this)
  }

  #extractDefaultEffort(configOptions) {
    const effortOpt = (configOptions || []).find(o => o.id === "effort" || o.category === "thought_level")
    if (!effortOpt) return null
    const supported = Array.isArray(effortOpt.options)
      ? effortOpt.options.map(o => String(o.value || "").toLowerCase()).filter(v => v && v !== "default")
      : []
    if (effortOpt.currentValue && effortOpt.currentValue !== "default") {
      return String(effortOpt.currentValue).toLowerCase()
    }
    if (supported.includes("high")) return "high"
    return supported.length ? supported[supported.length - 1] : null
  }

  async start() {
    this.workspaceDir = createIsolatedWorkspace(this.instructions, this.workDir)
    if (this.mcpEnabled) {
      await this.#startControlServer()
    }
    if (this.stopping || this.dead) {
      throw new BridgeError(503, "opencode-acp session closed", "session_closed")
    }

    this.child = spawnOpencode(this.cliPath, ["acp"], {
      cwd: this.workspaceDir,
      ...(this.accountEnv ? { env: this.accountEnv } : {}),
      accountEnv: false,
      stdio: ["pipe", "pipe", "pipe"],
    })

    this.child.stdin?.on("error", () => {})
    this.child.stdout?.on("data", chunk => this.#onStdout(chunk))
    this.child.stderr?.on("data", chunk => {
      if (this.stderrChunks.length < 64) {
        this.stderrChunks.push(chunk.toString("utf8"))
      }
    })
    this.child.on("error", err => this.#onProcessClose(err))
    this.child.on("close", code => {
      const detail = this.stderrChunks.join("").trim()
      this.#onProcessClose(new Error(detail || `opencode acp exited (${code})`))
    })

    await this.#rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "magpie-opencode-acp", version: "0.1.0" },
    })

    let mcpServers = []
    if (this.mcpEnabled) {
      const mcpEnv = [
        { name: "OPENCODE_BRIDGE_CONTROL_PORT", value: String(this.controlPort) },
        { name: "OPENCODE_BRIDGE_TOKEN", value: this.controlToken },
      ]
      if (process.env.OPENCODE_BRIDGE_MCP_TRACE) {
        mcpEnv.push({ name: "OPENCODE_BRIDGE_MCP_TRACE", value: process.env.OPENCODE_BRIDGE_MCP_TRACE })
      }
      mcpServers = [
        {
          name: "bridge",
          command: process.execPath,
          args: [MCP_SERVER_PATH],
          env: mcpEnv,
        },
      ]
    }

    const created = await this.#rpc("session/new", {
      cwd: this.workspaceDir,
      mcpServers,
    })

    this.sessionId = created?.sessionId
    this.configOptions = Array.isArray(created?.configOptions) ? created.configOptions : []
    if (!this.sessionId) {
      throw new BridgeError(502, "opencode acp did not return a sessionId")
    }
    this.ledgerEntry.sessionId = this.sessionId
    await recordMadeSession(this.ledgerEntry).catch(() => {})
    scheduleOrphanPrune({
      held: (entry) => [...activeSessions].some((session) => session.sessionId === entry.sessionId &&
        (session.ledgerEntry.profileId ?? "") === (entry.profileId ?? "")),
      deleteSession: (entry, signal) => deleteOrphanSession(this.cliPath, entry, signal),
    })
    const modelOpt = this.configOptions.find(o => o.id === "model")
    if (modelOpt?.currentValue) this.currentModel = modelOpt.currentValue
    const effortOpt = this.configOptions.find(o => o.id === "effort" || o.category === "thought_level")
    if (effortOpt?.currentValue) this.currentEffort = String(effortOpt.currentValue).toLowerCase()
    this.defaultEffort = this.#extractDefaultEffort(this.configOptions)
  }

  async #startControlServer() {
    this.controlServer = net.createServer(socket => {
      socket.on("error", () => {})
      socket.setEncoding("utf8")
      let buf = ""
      let handled = false

      socket.on("data", chunk => {
        if (handled) return
        buf += chunk
        const nl = buf.indexOf("\n")
        if (nl < 0) return
        handled = true
        const line = buf.slice(0, nl).trim()
        let req
        try {
          req = JSON.parse(line)
        } catch {
          socket.destroy()
          return
        }
        if (!req || req.token !== this.controlToken) {
          socket.destroy()
          return
        }

        if (req.kind === "watch") {
          this.watchSockets.add(socket)
          socket.on("close", () => this.watchSockets.delete(socket))
          return
        }

        if (req.kind === "list") {
          try {
            socket.end(JSON.stringify({ result: { tools: this.tools } }) + "\n")
          } catch {
            socket.destroy()
          }
          for (const resolve of [...this.listWaiters]) resolve()
          this.listWaiters.clear()
          return
        }

        if (req.kind === "call") {
          this.#acceptMcpCall(req, socket)
          return
        }

        socket.destroy()
      })
    })

    await new Promise((resolve, reject) => {
      this.controlServer.once("error", reject)
      this.controlServer.listen(0, "127.0.0.1", () => {
        this.controlServer.removeListener("error", reject)
        this.controlPort = this.controlServer.address().port
        resolve()
      })
    })
  }

  #sendControl(socket, payload) {
    try {
      if (!socket.destroyed) {
        socket.end(JSON.stringify(payload) + "\n")
      }
    } catch {
      try { socket.destroy() } catch {}
    }
  }

  async updateTools(newTools, { waitMs = 500 } = {}) {
    if (!this.mcpEnabled && newTools.length > 0) {
      throw new BridgeError(500, "opencode-acp: session was started without MCP tools support", "mcp_not_enabled")
    }
    const prevJson = JSON.stringify(this.tools)
    const nextJson = JSON.stringify(newTools)
    if (prevJson === nextJson) return false
    this.tools = newTools
    let liveWatchers = 0
    const notice = JSON.stringify({ event: "tools_changed" }) + "\n"
    for (const sock of this.watchSockets) {
      if (!sock.destroyed) {
        try {
          sock.write(notice)
          liveWatchers++
        } catch {}
      }
    }
    if (liveWatchers > 0 && waitMs > 0 && !this.dead) {
      await new Promise(resolve => {
        const onList = () => {
          clearTimeout(timer)
          this.listWaiters.delete(onList)
          resolve()
        }
        const timer = setTimeout(() => {
          this.listWaiters.delete(onList)
          resolve()
        }, waitMs)
        timer.unref?.()
        this.listWaiters.add(onList)
      })
    }
    return true
  }

  supportedEfforts() {
    const opt = this.configOptions.find(o => o.id === "effort" || o.category === "thought_level")
    if (!opt || !Array.isArray(opt.options)) return []
    return opt.options.map(o => String(o.value || "").toLowerCase()).filter(v => v && v !== "default")
  }

  async configureModelAndEffort(shortModelId, { thinkingEnabled, effort }) {
    if (this.dead || !this.sessionId) return
    const targetAcpModel = shortModelId.includes("/") ? shortModelId : `${GOOGLE_PLAN_PREFIX}${shortModelId}`
    if (this.currentModel !== targetAcpModel) {
      const res = await this.#rpc("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "model",
        value: targetAcpModel,
      })
      if (Array.isArray(res?.configOptions)) {
        this.configOptions = res.configOptions
        const effortOpt = this.configOptions.find(o => o.id === "effort" || o.category === "thought_level")
        this.currentEffort = effortOpt?.currentValue ? String(effortOpt.currentValue).toLowerCase() : null
        this.defaultEffort = this.#extractDefaultEffort(this.configOptions)
      }
      this.currentModel = targetAcpModel
    }

    const supported = this.supportedEfforts()
    if (!supported.length) return
    let targetEffort = null
    if (!thinkingEnabled) {
      targetEffort = supported.includes("minimal") ? "minimal" : (supported.includes("low") ? "low" : null)
    } else if (effort) {
      targetEffort = closestEffort(supported, effort)
    } else if (this.defaultEffort && supported.includes(this.defaultEffort)) {
      targetEffort = this.defaultEffort
    }
    if (targetEffort && this.currentEffort !== targetEffort) {
      const res = await this.#rpc("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "effort",
        value: targetEffort,
      })
      if (Array.isArray(res?.configOptions)) {
        this.configOptions = res.configOptions
      }
      this.currentEffort = targetEffort
    }
  }

  matchesHistoryPrefix(historyMessages) {
    return !this.dead && !this.historyInvalid && this.expectedMessages.length > 0 &&
      matchesHistory(this.expectedMessages, historyMessages)
  }

  matchesIdlePrefix(historyMessages) {
    return !this.turn && this.matchesHistoryPrefix(historyMessages)
  }

  matchesWaitingToolResults(toolResults) {
    const waiting = this.turn?.waitingCalls
    if (this.dead || this.turn?.done || this.turn?.cancelRequested || !waiting?.size) return false
    const ids = new Set(toolResults.map((block) => block.tool_use_id))
    return toolResults.length === waiting.size && ids.size === waiting.size &&
      [...ids].every((id) => waiting.has(id))
  }

  matchRenamedToolResults(history, toolResults) {
    const turn = this.turn
    if (this.dead || !turn || turn.done || turn.cancelRequested || turn.waitingCalls.size !== toolResults.length) return null
    const calls = lastAssistantCalls(history)
    const pending = [...turn.waitingCalls.values()]
    if (!pending.length || calls.length !== pending.length || !matchesHistory(turn.baseMessages, history.slice(0, latestAssistantRunStart(history)))) return null
    const expected = { role: "assistant", content: pending.map(({ id, name, input }) => ({ type: "tool_use", id, name, input })) }
    if (!sameHistory([expected], [{ role: "assistant", content: calls }])) return null
    const ids = new Map(calls.map((call, index) => [call.id, pending[index].id]))
    const mapped = toolResults.map((block) => ({ ...block, tool_use_id: ids.get(block.tool_use_id) }))
    return this.matchesWaitingToolResults(mapped) ? mapped : null
  }

  #resetStepReady(turn) {
    let resolveFn
    turn.stepSettled = false
    turn.stepReady = new Promise(resolve => {
      resolveFn = outcome => {
        if (turn.stepSettled) return
        turn.stepSettled = true
        resolve(outcome)
      }
    })
    turn.resolveStep = resolveFn
  }

  notifyStreamStarted(turn = this.turn) {
    if (!turn) return
    if (turn.sse?.isStarted() || turn.sse?.isClosed()) {
      turn.resolveStep?.({ ok: true })
    }
  }

  #createTurn(baseMessages, sse, { thinkingEnabled, signal }) {
    const turn = {
      id: randomUUID(),
      sse,
      thinkingEnabled,
      baseMessages: Array.isArray(baseMessages) ? [...baseMessages] : [],
      assistantBlocks: [],
      currentText: "",
      currentThinking: "",
      pendingBatch: [],
      batchTimer: null,
      waitingCalls: new Map(),
      done: false,
      cancelRequested: false,
      promptPromise: null,
      abortCleanup: null,
      stepSettled: false,
      stepReady: null,
      resolveStep: null,
    }
    this.#resetStepReady(turn)
    this.turn = turn
    this.#bindAbort(turn, signal)
    return turn
  }

  #bindAbort(turn, signal) {
    if (turn.abortCleanup) {
      turn.abortCleanup()
      turn.abortCleanup = null
    }
    if (!signal) return
    const onAbort = () => {
      if (turn === this.turn && !turn.done) {
        void this.cancelTurn(turn)
      }
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener("abort", onAbort, { once: true })
    turn.abortCleanup = () => signal.removeEventListener("abort", onAbort)
  }

  attachTurnStream(turn, sse, { thinkingEnabled, signal }) {
    turn.sse = sse
    turn.thinkingEnabled = thinkingEnabled
    turn.assistantBlocks = []
    turn.currentText = ""
    turn.currentThinking = ""
    this.#resetStepReady(turn)
    this.#bindAbort(turn, signal)
  }

  #scheduleBatchFlush(turn) {
    if (turn.done || turn.cancelRequested || !turn.pendingBatch.length) return
    if (!turn.sse || turn.sse.isClosed() || turn.waitingCalls.size > 0) return
    if (turn.batchTimer) return
    turn.batchTimer = setTimeout(() => {
      turn.batchTimer = null
      this.#flushToolBatch(turn)
    }, TOOL_BATCH_WINDOW_MS)
    turn.batchTimer.unref?.()
  }

  startTurn(promptParts, baseMessages, sse, { thinkingEnabled = true, signal = null } = {}) {
    if (this.dead || !this.sessionId) {
      throw new BridgeError(502, "opencode acp session is not running")
    }
    if (this.turn && !this.turn.done) {
      throw new BridgeError(503, "opencode-acp: conversation already has an active turn")
    }

    this.lastUsedAt = Date.now()
    this.lastRetryNotice = ""
    const turn = this.#createTurn(baseMessages, sse, { thinkingEnabled, signal })
    if (turn.cancelRequested) return turn

    turn.promptPromise = this.#rpc("session/prompt", {
      sessionId: this.sessionId,
      prompt: promptParts,
    }, { timeoutMs: 30 * 60 * 1000 })
      .then(result => {
        if (this.turn !== turn || turn.done || turn.cancelRequested) return
        this.#finalizeTurnSuccess(turn, result)
      })
      .catch(err => {
        if (this.turn !== turn || turn.done || turn.cancelRequested) return
        this.#finalizeTurnError(turn, err)
      })

    return turn
  }

  continueWith(turn, toolResults, extraUserBlocks = [], baseMessages = null) {
    if (!turn || turn !== this.turn || turn.done || turn.cancelRequested) return 0
    this.lastUsedAt = Date.now()
    if (Array.isArray(baseMessages)) {
      turn.baseMessages = [...baseMessages]
    }

    const matchingBlocks = []
    for (const block of toolResults) {
      const call = turn.waitingCalls.get(block.tool_use_id)
      if (call && !call.settled) matchingBlocks.push(block)
    }

    let delivered = 0
    for (let i = 0; i < matchingBlocks.length; i++) {
      const block = matchingBlocks[i]
      const call = turn.waitingCalls.get(block.tool_use_id)
      if (!call || call.settled) continue
      call.settled = true
      turn.waitingCalls.delete(block.tool_use_id)
      const extras = i === matchingBlocks.length - 1 ? extraUserBlocks : []
      const content = toolResultToMcpContent(block, extras)
      this.#sendControl(call.socket, {
        result: {
          content,
          isError: !!block.is_error,
        },
      })
      delivered++
    }

    // Prevent deadlock if client omitted a tool_result for any parallel call in the batch.
    if (delivered > 0 && turn.waitingCalls.size > 0) {
      for (const [id, call] of [...turn.waitingCalls]) {
        turn.waitingCalls.delete(id)
        if (!call.settled) {
          call.settled = true
          this.#sendControl(call.socket, {
            result: {
              content: [{ type: "text", text: "Tool execution skipped: client did not return a tool_result for this call." }],
              isError: true,
            },
          })
        }
      }
    }

    if (delivered > 0 && turn.pendingBatch.length > 0) {
      this.#scheduleBatchFlush(turn)
    }

    return delivered
  }

  #acceptMcpCall(req, socket) {
    const turn = this.turn
    if (!turn || turn.done || turn.cancelRequested) {
      this.#sendControl(socket, { error: { code: -32000, message: "No active turn" } })
      return
    }
    const call = {
      id: "toolu_" + randomUUID().replace(/-/g, "").slice(0, 24),
      name: req.name,
      input: req.arguments ?? {},
      socket,
      settled: false,
    }
    socket.on("close", () => {
      if (!call.settled) {
        call.settled = true
        turn.waitingCalls.delete(call.id)
        const idx = turn.pendingBatch.indexOf(call)
        if (idx >= 0) turn.pendingBatch.splice(idx, 1)
      }
    })
    turn.pendingBatch.push(call)
    this.#scheduleBatchFlush(turn)
  }

  #flushTextBuffersToHistory(turn) {
    if (turn.currentText) {
      turn.assistantBlocks.push({ type: "text", text: turn.currentText })
      turn.currentText = ""
    }
  }

  #flushToolBatch(turn) {
    if (turn.done || turn.cancelRequested || !turn.pendingBatch.length) return
    if (turn.waitingCalls.size > 0) return
    const sse = turn.sse
    if (!sse || sse.isClosed()) {
      // Keep pendingBatch queued until the next continuation stream attaches,
      // unless the turn itself has ended.
      return
    }

    const batch = turn.pendingBatch.splice(0, turn.pendingBatch.length)
    this.#flushTextBuffersToHistory(turn)

    for (const call of batch) {
      if (call.settled) continue
      turn.waitingCalls.set(call.id, call)
      turn.assistantBlocks.push({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: call.input,
      })
      sse.pushToolUse({ id: call.id, name: call.name, input: call.input })
    }

    if (turn.waitingCalls.size === 0) return

    // Pause HTTP stream with stop_reason: "tool_use" while holding MCP sockets open.
    turn.abortCleanup?.()
    turn.abortCleanup = null
    sse.finish({ stopReason: "tool_use" })
    turn.resolveStep?.({ ok: true })
    turn.sse = null
  }

  #finalizeTurnSuccess(turn, result) {
    if (turn.batchTimer) {
      clearTimeout(turn.batchTimer)
      turn.batchTimer = null
    }
    if (turn.pendingBatch.length) {
      this.#flushToolBatch(turn)
      if (turn.waitingCalls.size > 0) return
    }
    this.#flushTextBuffersToHistory(turn)
    turn.done = true
    turn.abortCleanup?.()
    turn.abortCleanup = null

    const assistantMsg = {
      role: "assistant",
      content: turn.assistantBlocks.length ? turn.assistantBlocks : [{ type: "text", text: "" }],
    }
    this.expectedMessages = historyRows([...turn.baseMessages, assistantMsg])
    this.turn = null
    this.lastUsedAt = Date.now()

    const stopReason = result?.stopReason === "max_tokens" ? "max_tokens" : "end_turn"
    if (turn.sse && !turn.sse.isClosed()) {
      turn.sse.finish({
        stopReason,
        usage: result?.usage || null,
      })
    }
    turn.resolveStep?.({ ok: true })
  }

  #finalizeTurnError(turn, err) {
    if (turn.batchTimer) {
      clearTimeout(turn.batchTimer)
      turn.batchTimer = null
    }
    turn.done = true
    turn.abortCleanup?.()
    turn.abortCleanup = null
    this.#rejectWaitingCalls(turn, err?.message || "Turn failed")
    if (this.turn === turn) {
      this.turn = null
      this.expectedMessages = []
    }

    const detail = err instanceof BridgeError
      ? err
      : [err?.message, this.lastRetryNotice].filter(Boolean).join(" — ")
    const classified = classifyAcpError(detail)
    const wasStarted = Boolean(turn.sse?.isStarted())

    if (!wasStarted && !turn.stepSettled) {
      turn.resolveStep?.({ ok: false, error: classified })
      return
    }

    if (turn.sse && !turn.sse.isClosed()) {
      turn.sse.fail(classified.message, anthropicErrorType(classified.statusCode))
    }
    turn.resolveStep?.({ ok: true })
  }

  #rejectWaitingCalls(turn, message) {
    for (const call of turn.pendingBatch.splice(0)) {
      if (!call.settled) {
        call.settled = true
        this.#sendControl(call.socket, { error: { code: -32000, message } })
      }
    }
    for (const [, call] of turn.waitingCalls) {
      if (!call.settled) {
        call.settled = true
        this.#sendControl(call.socket, { error: { code: -32000, message } })
      }
    }
    turn.waitingCalls.clear()
  }

  async cancelTurn(turn = this.turn) {
    if (!turn || turn.done || this.turn !== turn) return
    if (turn.cancelRequested) return turn.cancelPromise
    turn.cancelRequested = true
    this.historyInvalid = true
    this.expectedMessages = []
    clearTimeout(turn.batchTimer)
    turn.batchTimer = null
    this.#rejectWaitingCalls(turn, "Cancelled")
    turn.cancelPromise = (async () => {
      let promptSettled = false
      const prompt = Promise.resolve(turn.promptPromise).finally(() => { promptSettled = true })
      const cancelRpc = this.sessionId && !this.dead
        ? this.#rpc("session/cancel", { sessionId: this.sessionId }, { timeoutMs: PROMPT_IDLE_WAIT_MS })
        : Promise.resolve()
      let timer
      const deadline = new Promise((resolve) => {
        timer = setTimeout(resolve, 1500)
        timer.unref()
      })
      try {
        await Promise.race([Promise.allSettled([cancelRpc, prompt]), deadline])
      } finally {
        clearTimeout(timer)
      }
      if (!promptSettled) {
        await this.stop({ skipDelete: true })
        this.onCancelled?.()
        return
      }
      turn.done = true
      turn.abortCleanup?.()
      turn.abortCleanup = null
      if (this.turn === turn) this.turn = null
      if (turn.sse && !turn.sse.isClosed()) turn.sse.finish({ stopReason: "end_turn" })
      turn.resolveStep?.({ ok: true })
      this.onCancelled?.()
    })()
    return turn.cancelPromise
  }

  #onStdout(chunk) {
    this.stdoutBuffer += chunk.toString("utf8")
    let nl
    while ((nl = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, nl).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      this.#handleIncoming(msg)
    }
  }

  #handleIncoming(msg) {
    if (Object.hasOwn(msg, "id") && !msg.method) {
      const w = this.rpcWaiters.get(msg.id)
      if (!w) return
      this.rpcWaiters.delete(msg.id)
      clearTimeout(w.timer)
      if (msg.error) {
        const err = new Error(formatRpcError(msg.error))
        err.rpcCode = msg.error?.code
        err.rpcData = msg.error?.data
        w.reject(err)
      } else {
        w.resolve(msg.result)
      }
      return
    }

    if (msg.method === "session/update") {
      this.#onSessionUpdate(msg.params)
      return
    }

    if (msg.method === "session/request_permission" && Object.hasOwn(msg, "id")) {
      this.#onPermissionRequest(msg.id, msg.params)
      return
    }

    if (Object.hasOwn(msg, "id") && msg.method) {
      this.#sendRaw({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      })
    }
  }

  #onPermissionRequest(id, params) {
    const toolCall = params?.toolCall || {}
    const rawName = String(toolCall.name || toolCall.title || params?.permission || "")
    const stripped = rawName.replace(/^bridge[_/:]/, "")
    const allowed = stripped !== rawName && this.tools.some(t => t.name === stripped)
    const options = Array.isArray(params?.options) ? params.options : []
    const allowOpt = options.find(o => o.kind === "allow_once" || o.kind === "allow_always") || options[0]
    const rejectOpt = options.find(o => o.kind === "reject_once" || o.kind === "reject_always") || options[options.length - 1]
    const chosen = allowed ? allowOpt : rejectOpt
    this.#sendRaw({
      jsonrpc: "2.0",
      id,
      result: chosen
        ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
        : { outcome: { outcome: "cancelled" } },
    })
  }

  #onSessionUpdate(params) {
    const update = params?.update
    if (!update) return
    const turn = this.turn
    if (update.sessionUpdate === "session_info_update") {
      const retryMeta = update._meta?.["opencode/retry"]
      if (retryMeta?.message) {
        this.lastRetryNotice = String(retryMeta.message)
      }
      return
    }
    if (!turn || turn.done || turn.cancelRequested || !turn.sse || turn.sse.isClosed()) return

    if (update.sessionUpdate === "agent_thought_chunk") {
      const text = update.content?.type === "text" ? update.content.text : ""
      if (text && turn.thinkingEnabled && !/^(?:0|false|off)$/i.test(process.env.OPENCODE_ACP_THINKING?.trim() ?? "")) {
        turn.currentThinking += text
        turn.sse.pushThinking(text)
        turn.resolveStep?.({ ok: true })
      }
      return
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      const text = update.content?.type === "text" ? update.content.text : ""
      if (text) {
        turn.currentText += text
        turn.sse.pushText(text)
        turn.resolveStep?.({ ok: true })
      }
    }
  }

  #sendRaw(payload) {
    if (this.dead || !this.child?.stdin?.writable) return false
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n")
      return true
    } catch {
      return false
    }
  }

  #rpc(method, params, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
    if (this.dead) return Promise.reject(new Error("opencode acp session is closed"))
    const id = this.rpcSeq++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rpcWaiters.delete(id)
        reject(new Error(`opencode acp ${method} timed out`))
      }, timeoutMs)
      timer.unref?.()
      this.rpcWaiters.set(id, { resolve, reject, timer })
      if (!this.#sendRaw({ jsonrpc: "2.0", id, method, params })) {
        this.rpcWaiters.delete(id)
        clearTimeout(timer)
        reject(new Error(`failed to send ${method}`))
      }
    })
  }

  #onProcessClose(err) {
    if (this.dead) return
    this.dead = true
    for (const [, w] of this.rpcWaiters) {
      clearTimeout(w.timer)
      w.reject(err)
    }
    this.rpcWaiters.clear()
    if (this.turn && !this.turn.done) {
      this.#finalizeTurnError(this.turn, err)
    }
    this.#closeControlResources()
    activeSessions.delete(this)
    const dir = this.workspaceDir
    this.workspaceDir = null
    void removeDirSafe(dir)
  }

  #closeControlResources() {
    for (const resolve of [...this.listWaiters]) resolve()
    this.listWaiters.clear()
    for (const sock of this.watchSockets) {
      try { sock.destroy() } catch {}
    }
    this.watchSockets.clear()
    try { this.controlServer?.close() } catch {}
    this.controlServer = null
  }

  async stop({ skipDelete = false } = {}) {
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    this.stopPromise = this.#doStop(skipDelete)
    return this.stopPromise
  }

  async #doStop(skipDelete) {
    if (this.turn && !this.turn.done) {
      const turn = this.turn
      this.#rejectWaitingCalls(turn, "Session stopped")
      turn.done = true
      turn.abortCleanup?.()
      turn.abortCleanup = null
      const wasStarted = Boolean(turn.sse?.isStarted())
      if (!wasStarted && !turn.stepSettled) {
        turn.resolveStep?.({ ok: false, error: new BridgeError(503, "opencode-acp session closed", "session_closed") })
      } else {
        if (turn.sse && !turn.sse.isClosed()) {
          turn.sse.fail("Session closed", "overloaded_error")
        }
        turn.resolveStep?.({ ok: true })
      }
      this.turn = null
    }
    if (!skipDelete && this.sessionId && !this.dead) {
      await Promise.race([
        this.#rpc("session/delete", { sessionId: this.sessionId }, { timeoutMs: 1500 })
          .then(() => forgetMadeSession(this.ledgerEntry)).catch(() => {}),
        new Promise(r => {
          const t = setTimeout(r, 1500)
          t.unref?.()
        }),
      ])
    }
    this.dead = true
    for (const [, w] of this.rpcWaiters) {
      clearTimeout(w.timer)
      w.reject(new Error("Session stopped"))
    }
    this.rpcWaiters.clear()
    this.#closeControlResources()
    try { this.child?.stdin?.end() } catch {}
    if (this.child?.pid) await killProcessTree(this.child.pid)
    activeSessions.delete(this)
    const dir = this.workspaceDir
    this.workspaceDir = null
    await removeDirSafe(dir)
  }

  stopSync({ killChild = true } = {}) {
    if (this.dead && !this.workspaceDir) return
    this.dead = true
    this.stopping = true
    if (this.turn && !this.turn.done) {
      this.#rejectWaitingCalls(this.turn, "Process exiting")
      this.turn.done = true
      this.turn = null
    }
    this.#closeControlResources()
    try { this.child?.stdin?.end() } catch {}
    if (killChild && this.child?.pid) killProcessTreeSync(this.child.pid)
    activeSessions.delete(this)
    removeDirSyncSafe(this.workspaceDir)
    this.workspaceDir = null
  }
}

export function reapAllSessionsSync({ platform = process.platform, spawn = spawnSync } = {}) {
  const sessions = [...activeSessions]
  if (platform === "win32") {
    const spec = windowsTreeKill(sessions.map((session) => session.child?.pid))
    if (spec) {
      try { spawn(spec.file, spec.args, { timeout: 4000, windowsHide: true, stdio: "ignore" }) } catch {}
    }
  }
  for (const session of sessions) session.stopSync({ killChild: platform !== "win32" })
}
