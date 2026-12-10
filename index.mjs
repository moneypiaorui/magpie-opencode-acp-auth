import { createHash } from "node:crypto"
import {
  blockToAcpParts,
  BridgeError,
  estimateInputTokens,
  extractInstructions,
  formatConversationReplay,
  jsonError,
  jsonResponseFromStream,
  makeAnthropicSseController,
  messageDigest,
  normalizeToolCatalog,
  requestedEffort,
  sanitizeInputSchema,
  trailingMessages,
  validateBody,
} from "./lib/anthropic.mjs"
import { OpencodeAcpSession, reapAllSessionsSync } from "./lib/acp-session.mjs"
import {
  FALLBACK_MODELS,
  findOpencodeCli,
  GOOGLE_PLAN_PREFIX,
  probeAcpCatalog,
  probeAuth,
  readCachedCatalog,
  writeCachedCatalog,
} from "./lib/opencode-cli.mjs"

export const PROVIDER_ID = "opencode-acp"
export const PROVIDER_NAME = "OpenCode ACP (Google AI)"
const NPM_ANTHROPIC = "@ai-sdk/anthropic"
const IDLE_TTL_MS = 30 * 60 * 1000
const MAX_POOL_SIZE = 16

const sessionPool = new Map()
const convLocks = new Map()

let cachedCatalog = null
let warmingPromise = null
let lastCatalogError = ""

function requestHeader(fetchInput, init, name) {
  const target = name.toLowerCase()
  const scan = headers => {
    if (!headers) return ""
    if (typeof headers.get === "function") return headers.get(name) || headers.get(target) || ""
    if (Array.isArray(headers)) {
      for (const [k, v] of headers) {
        if (String(k).toLowerCase() === target) return String(v ?? "")
      }
      return ""
    }
    if (typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === target) return String(v ?? "")
      }
    }
    return ""
  }
  return scan(init?.headers) || scan(fetchInput?.headers) || ""
}

async function readBodyText(fetchInput, init) {
  if (init?.body != null) {
    if (typeof init.body === "string") return init.body
    if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
      return new TextDecoder().decode(init.body)
    }
    if (typeof init.body.text === "function") return await init.body.text()
    return String(init.body)
  }
  if (typeof fetchInput?.text === "function") return await fetchInput.text()
  return ""
}

export function conversationKey(body, sessionScope, workDir, instructions = "") {
  const firstUser = Array.isArray(body?.messages)
    ? body.messages.find(m => m?.role === "user")
    : null
  const systemHash = instructions
    ? createHash("sha256").update(instructions).digest("hex").slice(0, 16)
    : ""
  const seed = JSON.stringify({
    scope: sessionScope || "",
    workDir: workDir || "",
    system: systemHash,
    first: firstUser ? messageDigest(firstUser) : "",
  })
  return createHash("sha256").update(seed).digest("hex").slice(0, 24)
}

async function withConvLock(convKey, fn) {
  const prev = convLocks.get(convKey) || Promise.resolve()
  let release
  const next = new Promise(resolve => { release = resolve })
  convLocks.set(convKey, prev.then(() => next, () => next))
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (convLocks.get(convKey) === next) convLocks.delete(convKey)
  }
}

async function pruneIdleSessions() {
  const now = Date.now()
  for (const [key, proc] of [...sessionPool]) {
    if (proc.dead) {
      sessionPool.delete(key)
      continue
    }
    if (!proc.turn && now - proc.lastUsedAt > IDLE_TTL_MS) {
      sessionPool.delete(key)
      void proc.stop()
    }
  }
}

async function evictOldestIdleIfFull() {
  while (sessionPool.size >= MAX_POOL_SIZE) {
    let oldestKey = null
    let oldestTime = Infinity
    for (const [key, proc] of sessionPool) {
      if (!proc.turn && proc.lastUsedAt < oldestTime) {
        oldestTime = proc.lastUsedAt
        oldestKey = key
      }
    }
    if (!oldestKey) break
    const victim = sessionPool.get(oldestKey)
    sessionPool.delete(oldestKey)
    await victim?.stop()
  }
}

function startCatalogWarm(cliPath) {
  if (!cliPath) return null
  if (warmingPromise) return warmingPromise
  warmingPromise = (async () => {
    try {
      const models = await probeAcpCatalog(cliPath)
      if (models.length > 0) {
        cachedCatalog = { models, isFallback: false, fetchedAt: Date.now() }
        lastCatalogError = ""
        writeCachedCatalog(models)
      }
    } catch (err) {
      lastCatalogError = err?.message || "Failed to probe opencode acp models"
    } finally {
      warmingPromise = null
    }
  })()
  return warmingPromise
}

async function loadModelCatalog(cliPath, { refresh = false } = {}) {
  if (refresh && cliPath) {
    try {
      const models = await probeAcpCatalog(cliPath)
      if (models.length > 0) {
        cachedCatalog = { models, isFallback: false, fetchedAt: Date.now() }
        lastCatalogError = ""
        writeCachedCatalog(models)
        return cachedCatalog
      }
    } catch (err) {
      lastCatalogError = err?.message || "Failed to refresh opencode acp models"
    }
  }

  if (cachedCatalog && !cachedCatalog.isFallback) return cachedCatalog

  const disk = readCachedCatalog()
  if (disk && disk.models?.length > 0) {
    cachedCatalog = { models: disk.models, isFallback: false, fetchedAt: disk.fetchedAt || Date.now() }
    return cachedCatalog
  }

  if (cliPath) startCatalogWarm(cliPath)
  cachedCatalog = { models: FALLBACK_MODELS, isFallback: true, fetchedAt: 0 }
  return cachedCatalog
}

export function resolveModelSpec(catalog, rawModel) {
  let id = String(rawModel || "").trim()
  if (id.includes("/")) id = id.split("/").pop()
  id = id.replace(/\[1m\]$/i, "")

  const models = catalog?.models || FALLBACK_MODELS
  let match = models.find(m => m.id === id)
  let suffixEffort = ""

  if (!match) {
    const suffixMatch = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i.exec(id)
    if (suffixMatch) {
      const base = suffixMatch[1]
      const candidate = models.find(m => m.id === base)
      if (candidate) {
        match = candidate
        suffixEffort = suffixMatch[2].toLowerCase()
      }
    }
  }

  if (!match && id) {
    match = {
      id,
      acpId: `${GOOGLE_PLAN_PREFIX}${id}`,
      name: id,
      efforts: ["low", "medium", "high", "xhigh"],
    }
  }
  if (!match) match = models[0]
  return { model: match, suffixEffort }
}

function streamResponse(sse, body, rawModel) {
  const headers = {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  }
  const resp = new Response(sse.stream, { status: 200, headers })
  if (body.stream === false) {
    return jsonResponseFromStream(resp, rawModel)
  }
  return resp
}

export async function resetBridgeStateForTests() {
  if (warmingPromise) {
    try {
      await warmingPromise
    } catch {}
  }
  for (const [, proc] of [...sessionPool]) {
    await proc.stop()
  }
  sessionPool.clear()
  convLocks.clear()
  cachedCatalog = null
  warmingPromise = null
  lastCatalogError = ""
}

export async function OpencodeAcpBridgePlugin() {
  return {
    auth: {
      provider: PROVIDER_ID,
      cli: {
        name: "opencode",
        installed: () => !!findOpencodeCli(),
      },
      methods: [
        {
          type: "oauth",
          label: "Use local OpenCode Google AI plan",
          labels: {
            zh: "使用本地 OpenCode Google AI 订阅",
            "zh-TW": "使用本機 OpenCode Google AI 訂閱",
            ja: "ローカル OpenCode Google AI プランを使用",
          },
          authorize: async () => {
            const failAuto = error => ({
              url: "",
              instructions: error,
              method: "auto",
              callback: async () => ({
                type: "failed",
                error,
              }),
            })

            const cliPath = findOpencodeCli()
            if (!cliPath) {
              return failAuto("opencode CLI not found. Install OpenCode first and run `opencode auth login`.")
            }
            const authInfo = await probeAuth(cliPath)
            let models = []
            try {
              models = await probeAcpCatalog(cliPath)
            } catch {}

            if (!authInfo.signedIn && models.length === 0) {
              return failAuto(
                authInfo.error
                  ? `OpenCode is not signed in (${authInfo.error}). Run \`opencode auth login\` first.`
                  : "OpenCode is not signed in to Google AI plan. Run `opencode auth login` in your terminal first.",
              )
            }

            if (models.length > 0) {
              cachedCatalog = { models, isFallback: false, fetchedAt: Date.now() }
              lastCatalogError = ""
              writeCachedCatalog(models, authInfo.email)
            }

            return {
              url: "",
              instructions: "",
              method: "auto",
              callback: async () => ({
                type: "success",
                key: "opencode-acp",
                ...(authInfo.email ? { metadata: { email: authInfo.email } } : {}),
              }),
            }
          },
        },
      ],
      loader: async () => {
        return {
          baseURL: "opencode-acp://local",
          apiKey: "opencode-acp",
          fetch: async (fetchInput, init = {}) => {
            const requestUrl = typeof fetchInput === "string"
              ? fetchInput
              : fetchInput instanceof URL
                ? fetchInput.href
                : fetchInput?.url || ""

            if (/\/count[_-]tokens(?:$|[/?#])/i.test(requestUrl)) {
              try {
                const raw = await readBodyText(fetchInput, init)
                const parsed = JSON.parse(raw)
                if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) {
                  return jsonError(400, "invalid count_tokens request")
                }
                return new Response(JSON.stringify({ input_tokens: estimateInputTokens(parsed) }), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                })
              } catch (error) {
                return jsonError(400, error.message)
              }
            }

            const cliPath = findOpencodeCli()
            if (!cliPath) {
              return jsonError(503, "opencode CLI not found on this machine", "cli_not_found")
            }

            let body
            try {
              const raw = await readBodyText(fetchInput, init)
              body = JSON.parse(raw)
              validateBody(body)
            } catch (error) {
              return jsonError(error.statusCode ?? 400, error.message, error.code, { noRetry: error.noRetry })
            }

            const rawModel = String(body.model || "")
            const catalog = await loadModelCatalog(cliPath)
            const { model, suffixEffort } = resolveModelSpec(catalog, rawModel)
            const effortHeader = requestHeader(fetchInput, init, "x-magpie-effort")
            const { thinkingEnabled, effort } = requestedEffort(body, effortHeader, suffixEffort)

            const instructions = extractInstructions(body)
            const sessionHeader = requestHeader(fetchInput, init, "x-magpie-session")
            const subagentHeader = requestHeader(fetchInput, init, "x-magpie-subagent")
            const workDir = requestHeader(fetchInput, init, "x-magpie-work-dir")
            const sessionScope = [sessionHeader, subagentHeader].filter(Boolean).join(":")
            const convKey = conversationKey(body, sessionScope, workDir, instructions)

            const tools = normalizeToolCatalog(body.tools)
            const inputTokens = estimateInputTokens(body)
            const { history, toolResults, nonToolBlocks, lastBlocks, isUserLast } = trailingMessages(body.messages)
            const effectiveModelId = rawModel || model.id

            try {
              const step = await withConvLock(convKey, async () => {
                await pruneIdleSessions()
                const existing = sessionPool.get(convKey)

                // 1. Continue an active tool_use turn waiting for tool_result blocks.
                if (existing && !existing.dead && existing.turn) {
                  if (
                    existing.workDir === workDir
                    && existing.instructions === instructions
                    && existing.matchesWaitingToolResults(toolResults)
                  ) {
                    const turn = existing.turn
                    await existing.updateTools(tools)
                    const sse = makeAnthropicSseController({
                      model: effectiveModelId,
                      inputTokens,
                      onCancel: () => void existing.cancelTurn(turn),
                      onFirstEvent: () => existing.notifyStreamStarted(turn),
                    })
                    existing.attachTurnStream(turn, sse, {
                      thinkingEnabled,
                      signal: init.signal,
                    })
                    const delivered = existing.continueWith(turn, toolResults, nonToolBlocks, body.messages)
                    if (delivered > 0) {
                      return { proc: existing, sse, stepReady: turn.stepReady }
                    }
                  }

                  // Reject concurrent turn when conversation already has an active in-flight stream.
                  if (!existing.turn.done && !existing.turn.waitingCalls.size && !existing.turn.cancelRequested) {
                    throw new BridgeError(503, "opencode-acp: this conversation already has an active response", "busy")
                  }

                  // Stale / mismatched tool_use turn: tear it down and replay cleanly below.
                  sessionPool.delete(convKey)
                  await existing.stop()
                }

                // 2. Reuse idle session if prefix history, instructions, and workDir match.
                if (
                  existing
                  && !existing.dead
                  && !existing.turn
                  && isUserLast
                  && existing.workDir === workDir
                  && existing.instructions === instructions
                  && toolResults.length === 0
                  && existing.matchesIdlePrefix(history)
                ) {
                  await existing.updateTools(tools)
                  await existing.configureModelAndEffort(model.acpId, { thinkingEnabled, effort })
                  let turn = null
                  const sse = makeAnthropicSseController({
                    model: effectiveModelId,
                    inputTokens,
                    onCancel: () => void existing.cancelTurn(turn || undefined),
                    onFirstEvent: () => existing.notifyStreamStarted(turn || undefined),
                  })
                  const parts = blockToAcpParts(lastBlocks)
                  turn = existing.startTurn(
                    parts.length ? parts : [{ type: "text", text: "" }],
                    body.messages,
                    sse,
                    { thinkingEnabled, signal: init.signal },
                  )
                  return { proc: existing, sse, stepReady: turn.stepReady }
                }

                // 3. Start a fresh ACP session and replay conversation messages if needed.
                if (existing) {
                  sessionPool.delete(convKey)
                  await existing.stop()
                }
                await evictOldestIdleIfFull()

                const proc = new OpencodeAcpSession({
                  cliPath,
                  convKey,
                  workDir,
                  instructions,
                  tools,
                })
                await proc.start()
                await proc.configureModelAndEffort(model.acpId, { thinkingEnabled, effort })
                sessionPool.set(convKey, proc)

                let turn = null
                const sse = makeAnthropicSseController({
                  model: effectiveModelId,
                  inputTokens,
                  onCancel: () => void proc.cancelTurn(turn || undefined),
                  onFirstEvent: () => proc.notifyStreamStarted(turn || undefined),
                })
                const replayParts = formatConversationReplay(body.messages)
                turn = proc.startTurn(replayParts, body.messages, sse, {
                  thinkingEnabled,
                  signal: init.signal,
                })
                return { proc, sse, stepReady: turn.stepReady }
              })

              const ready = await step.stepReady
              if (!ready.ok) {
                if (step.proc?.dead && sessionPool.get(convKey) === step.proc) {
                  sessionPool.delete(convKey)
                }
                throw ready.error
              }

              return streamResponse(step.sse, body, effectiveModelId)
            } catch (error) {
              return jsonError(error.statusCode ?? 502, error.message, error.code, {
                noRetry: error.noRetry,
                retryAfter: error.retryAfter,
                headers: error.headers,
              })
            }
          },
        }
      },
    },
    config: async cfg => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER_ID] ?? {}
      cfg.provider[PROVIDER_ID] = {
        npm: NPM_ANTHROPIC,
        ...was,
        name: was.name || PROVIDER_NAME,
      }
    },
    provider: {
      id: PROVIDER_ID,
      npm: NPM_ANTHROPIC,
      warming: () => warmingPromise,
      models: async (_given, ctx) => {
        const cliPath = findOpencodeCli()
        const catalog = await loadModelCatalog(cliPath, { refresh: ctx?.refresh === true })
        const out = {}
        if (!cliPath || catalog.isFallback) {
          out[Symbol.for("magpie.fellBack")] = true
          out[Symbol.for("magpie.fellBackWhy")] = !cliPath
            ? "opencode CLI not found on PATH"
            : (lastCatalogError || "discovering Google AI plan models from opencode acp")
        }
        for (const model of catalog.models) {
          const efforts = Array.isArray(model.efforts) ? model.efforts : []
          out[model.id] = {
            id: model.id,
            name: model.name || model.id,
            npm: NPM_ANTHROPIC,
            limit: { context: 1048576, output: 65536 },
            api: { id: model.id, url: "opencode-acp://local", npm: NPM_ANTHROPIC },
            capabilities: {
              attachment: true,
              input: { text: true, image: true },
              output: { text: true },
              ...(efforts.length ? { reasoning: true } : {}),
            },
            ...(efforts.length ? {
              reasoning: true,
              variants: Object.fromEntries(efforts.map(e => [e, {}])),
            } : {}),
          }
        }
        return out
      },
    },
  }
}

process.once("exit", reapAllSessionsSync)

export { sanitizeInputSchema }
export default { id: PROVIDER_ID, server: OpencodeAcpBridgePlugin }
