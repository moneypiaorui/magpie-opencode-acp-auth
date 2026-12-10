import { execFileSync, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/

export const GOOGLE_PLAN_PREFIX = "google-ai-plan/"

export const FALLBACK_MODELS = [
  {
    id: "gemini-4-hydrogen",
    acpId: "google-ai-plan/gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
  },
  {
    id: "gemini-4-neon",
    acpId: "google-ai-plan/gemini-4-neon",
    name: "Gemini 4 Neon",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
  },
  {
    id: "gemini-4-carbon",
    acpId: "google-ai-plan/gemini-4-carbon",
    name: "Gemini 4 Carbon",
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
  },
  {
    id: "gemini-3.5-flash-lite",
    acpId: "google-ai-plan/gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash Lite",
    efforts: ["minimal", "low", "medium", "high"],
    defaultEffort: "high",
  },
  {
    id: "gemini-flash-lite-latest",
    acpId: "google-ai-plan/gemini-flash-lite-latest",
    name: "Gemini Flash-Lite Latest",
    efforts: ["minimal", "low", "medium", "high"],
    defaultEffort: "high",
  },
]

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_RE, "")
}

export function cleanModelName(rawName, shortId) {
  const text = String(rawName ?? "").trim()
  if (!text) return shortId
  const slash = text.indexOf(" / ")
  if (slash >= 0) return text.slice(slash + 3).trim() || shortId
  return text
}

export function formatRpcError(rpcError) {
  if (!rpcError || typeof rpcError !== "object") return String(rpcError || "ACP error")
  const parts = []
  if (typeof rpcError.message === "string" && rpcError.message.trim()) {
    parts.push(rpcError.message.trim())
  }
  const data = rpcError.data
  if (typeof data === "string" && data.trim()) {
    if (!parts.includes(data.trim())) parts.push(data.trim())
  } else if (data && typeof data === "object") {
    const detail = data.message || data.details || data.error
    if (typeof detail === "string" && detail.trim()) {
      if (!parts.includes(detail.trim())) parts.push(detail.trim())
    } else {
      try {
        const raw = JSON.stringify(data)
        if (raw && raw !== "{}") parts.push(raw)
      } catch {}
    }
  }
  return parts.join(": ") || "ACP error"
}

export function resolveCmdShim(shimPath) {
  if (!shimPath || process.platform !== "win32") return shimPath
  if (!/\.(?:cmd|bat)$/i.test(shimPath)) return shimPath
  let body = ""
  try {
    body = fs.readFileSync(shimPath, "utf8")
  } catch {
    return shimPath
  }
  const dir = path.dirname(shimPath)
  const dp0 = dir.endsWith(path.sep) ? dir : dir + path.sep
  const exeMatches = [...body.matchAll(/"([^"\r\n]*opencode\.exe)"/gi)]
  for (const m of exeMatches) {
    const candidate = path.resolve(m[1].replace(/%~dp0\\?/gi, dp0))
    if (fs.existsSync(candidate)) return candidate
  }
  const unquoted = [...body.matchAll(/([^\s"'\r\n]*opencode\.exe)/gi)]
  for (const m of unquoted) {
    const candidate = path.resolve(m[1].replace(/%~dp0\\?/gi, dp0))
    if (fs.existsSync(candidate)) return candidate
  }
  return shimPath
}

export function findOpencodeCli() {
  const candidates = []
  if (process.env.OPENCODE_ACP_BIN) candidates.push(process.env.OPENCODE_ACP_BIN)
  if (process.env.OPENCODE_BIN) candidates.push(process.env.OPENCODE_BIN)

  if (process.platform === "win32") {
    try {
      const out = execFileSync("where.exe", ["opencode"], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      })
      for (const line of out.split(/\r?\n/)) {
        const p = line.trim()
        if (p) candidates.push(p)
      }
    } catch {}

    const home = os.homedir()
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming")
    candidates.push(
      path.join(home, ".opencode", "bin", "opencode.exe"),
      path.join(localAppData, "pnpm", "bin", "opencode.cmd"),
      path.join(localAppData, "pnpm", "opencode.cmd"),
      path.join(appData, "npm", "opencode.cmd"),
      path.join(localAppData, "Programs", "opencode", "opencode.exe"),
    )
  } else {
    try {
      const out = execFileSync("which", ["opencode"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      })
      for (const line of out.split(/\r?\n/)) {
        const p = line.trim()
        if (p) candidates.push(p)
      }
    } catch {}
    const home = os.homedir()
    candidates.push(
      path.join(home, ".opencode", "bin", "opencode"),
      "/usr/local/bin/opencode",
      "/opt/homebrew/bin/opencode",
    )
  }

  for (const raw of candidates) {
    if (!raw || !fs.existsSync(raw)) continue
    const resolved = resolveCmdShim(raw)
    if (fs.existsSync(resolved) && !/\.(?:cmd|bat)$/i.test(resolved)) {
      return resolved
    }
  }
  for (const raw of candidates) {
    if (!raw || !fs.existsSync(raw)) continue
    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(raw)) {
      try {
        const body = fs.readFileSync(raw, "utf8")
        if (/opencode\.exe/i.test(body) && resolveCmdShim(raw) === raw) {
          continue
        }
      } catch {}
    }
    return raw
  }
  return null
}

function quoteWinCmdArg(arg) {
  const s = String(arg ?? "")
  if (!s.length) return '""'
  if (!/[\s"&|<>^()]/.test(s)) return s
  return `"${s.replace(/"/g, '""')}"`
}

function withProxyScheme(value, defaultScheme = "http") {
  const trimmed = String(value ?? "").trim()
  if (!trimmed) return ""
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  return `${defaultScheme}://${trimmed}`
}

export function parseWinSystemProxy(regOutput) {
  const text = String(regOutput ?? "")
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\s*$/m.exec(text)
  if (!enableMatch) return null
  const rawEnable = enableMatch[1]
  const enabled = rawEnable.toLowerCase().startsWith("0x")
    ? Number.parseInt(rawEnable.slice(2), 16)
    : Number.parseInt(rawEnable, 10)
  if (enabled !== 1) return null

  const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/m.exec(text)
  if (!serverMatch) return null
  const rawServer = serverMatch[1].trim()
  if (!rawServer) return null

  let httpProxy = ""
  let httpsProxy = ""
  if (rawServer.includes("=")) {
    const map = {}
    for (const part of rawServer.split(";")) {
      const eq = part.indexOf("=")
      if (eq <= 0) continue
      const proto = part.slice(0, eq).trim().toLowerCase()
      const addr = part.slice(eq + 1).trim()
      if (!addr) continue
      map[proto] = withProxyScheme(addr, proto.startsWith("socks") ? "socks5" : "http")
    }
    httpProxy = map.http || map.https || map.socks || ""
    httpsProxy = map.https || map.http || map.socks || ""
  } else {
    const url = withProxyScheme(rawServer, "http")
    httpProxy = url
    httpsProxy = url
  }

  if (!httpProxy && !httpsProxy) return null
  const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+?)\s*$/m.exec(text)
  const extraNoProxy = overrideMatch
    ? overrideMatch[1]
        .split(";")
        .map(s => s.trim())
        .filter(s => s && s.toLowerCase() !== "<local>")
    : []
  const noProxySet = new Set([...extraNoProxy, "127.0.0.1", "localhost", "::1"])
  return {
    httpProxy,
    httpsProxy,
    noProxy: [...noProxySet].join(","),
  }
}

let winProxyCache = { checkedAt: 0, value: null }

function detectWinSystemProxy() {
  if (process.platform !== "win32") return null
  const now = Date.now()
  if (now - winProxyCache.checkedAt < 30_000) return winProxyCache.value
  let parsed = null
  try {
    const out = execFileSync(
      "reg.exe",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      {
        encoding: "utf8",
        timeout: 1500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    )
    parsed = parseWinSystemProxy(out)
  } catch {}
  winProxyCache = { checkedAt: now, value: parsed }
  return parsed
}

export function applySystemProxyEnv(baseEnv, proxy) {
  if (!proxy) return baseEnv
  const src = baseEnv || process.env
  if (src.OPENCODE_ACP_NO_SYSTEM_PROXY === "1") return baseEnv
  if (
    src.HTTPS_PROXY || src.https_proxy
    || src.HTTP_PROXY || src.http_proxy
    || src.ALL_PROXY || src.all_proxy
  ) {
    return baseEnv
  }
  const env = { ...src }
  if (proxy.httpProxy) {
    env.HTTP_PROXY = proxy.httpProxy
    env.http_proxy = proxy.httpProxy
  }
  if (proxy.httpsProxy) {
    env.HTTPS_PROXY = proxy.httpsProxy
    env.https_proxy = proxy.httpsProxy
  }
  if (!env.NO_PROXY && !env.no_proxy) {
    env.NO_PROXY = proxy.noProxy
    env.no_proxy = proxy.noProxy
  }
  return env
}

export function spawnOpencode(cliPath, args, opts = {}) {
  if (/\.(?:mjs|cjs|js)$/i.test(cliPath)) {
    return spawn(process.execPath, [cliPath, ...args], {
      ...opts,
      windowsHide: true,
    })
  }
  const env = process.platform === "win32"
    ? applySystemProxyEnv(opts.env, detectWinSystemProxy())
    : opts.env
  const spawnOpts = env ? { ...opts, env } : opts
  const isBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cliPath)
  if (isBatch) {
    const cmdLine = `"${[cliPath, ...args].map(quoteWinCmdArg).join(" ")}"`
    return spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
      ...spawnOpts,
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
  }
  return spawn(cliPath, args, {
    ...spawnOpts,
    windowsHide: true,
  })
}

export function parseAuthList(stdout) {
  const clean = stripAnsi(stdout)
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const entries = []
  for (const line of lines) {
    if (/^[┌├└│─\s]+$/.test(line)) continue
    if (/^provider\b/i.test(line) && /\bstatus\b/i.test(line)) continue
    if (/\b(?:no\s+credentials|not\s+(?:connected|logged|signed|stored|configured)|0\s+credentials)\b/i.test(line)) continue
    const stored = /\b(stored|connected|oauth|api)\b/i.test(line)
    if (!stored) continue
    const emailMatch = EMAIL_RE.exec(line)
    entries.push({
      line,
      email: emailMatch ? emailMatch[0] : "",
      isGooglePlan: /google|ai\s*plan|\bplan\b/i.test(line),
    })
  }
  const google = entries.find(e => e.isGooglePlan) || entries.find(e => e.email) || entries[0] || null
  return {
    signedIn: entries.length > 0,
    email: google?.email || "",
    entries,
    raw: clean.trim(),
  }
}

export async function probeAuth(cliPath, { timeoutMs = 10_000 } = {}) {
  if (!cliPath) return { signedIn: false, email: "", error: "opencode CLI not found on this machine" }
  return new Promise(resolve => {
    let stdout = ""
    let stderr = ""
    let settled = false
    const child = spawnOpencode(cliPath, ["auth", "list"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      void killProcessTree(child.pid)
      finish({ signedIn: false, email: "", error: "opencode auth list timed out" })
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on("data", chunk => { stdout += chunk.toString("utf8") })
    child.stderr?.on("data", chunk => { stderr += chunk.toString("utf8") })
    child.on("error", err => finish({ signedIn: false, email: "", error: err.message }))
    child.on("close", code => {
      const parsed = parseAuthList(stdout)
      if (!parsed.signedIn && code !== 0 && stderr.trim()) {
        finish({ ...parsed, error: stripAnsi(stderr).trim() })
        return
      }
      finish(parsed)
    })
  })
}

export async function killProcessTree(pid) {
  if (!pid) return
  if (process.platform === "win32") {
    await new Promise(resolve => {
      try {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        })
        const timer = setTimeout(() => {
          try { killer.kill() } catch {}
          resolve()
        }, 5000)
        timer.unref?.()
        killer.on("error", () => {
          clearTimeout(timer)
          resolve()
        })
        killer.on("close", () => {
          clearTimeout(timer)
          resolve()
        })
      } catch {
        resolve()
      }
    })
    return
  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {}
}

export function killProcessTreeSync(pid) {
  if (!pid) return
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      })
    } catch {}
    return
  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {}
}

export async function removeDirSafe(dirPath) {
  if (!dirPath) return
  try {
    await fs.promises.rm(dirPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  } catch {}
}

const SLEEP_ARRAY = typeof SharedArrayBuffer === "function"
  ? new Int32Array(new SharedArrayBuffer(4))
  : null

function sleepSync(ms) {
  if (SLEEP_ARRAY) {
    try {
      Atomics.wait(SLEEP_ARRAY, 0, 0, ms)
      return
    } catch {}
  }
  const until = Date.now() + ms
  while (Date.now() < until) {}
}

export function removeDirSyncSafe(dirPath, retries = 6) {
  if (!dirPath) return
  for (let i = 0; i <= retries; i++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
      return
    } catch {
      if (i === retries) return
      sleepSync(40)
    }
  }
}

export function createIsolatedWorkspace(systemPrompt = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-opencode-acp-"))
  const config = {
    $schema: "https://opencode.ai/config.json",
    permission: {
      "*": "deny",
      "bridge*": "allow",
    },
    skills: false,
    agent: {
      build: {
        prompt: systemPrompt || "You are a helpful AI assistant. Follow the user's instructions accurately and use any declared tools when needed.",
      },
    },
  }
  fs.writeFileSync(path.join(dir, "opencode.json"), JSON.stringify(config), { mode: 0o600 })
  return dir
}

export async function probeAcpCatalog(cliPath, { timeoutMs = 20_000 } = {}) {
  if (!cliPath) throw new Error("opencode CLI not found")
  const workDir = createIsolatedWorkspace("Catalog probe")
  const child = spawnOpencode(cliPath, ["acp"], {
    cwd: workDir,
    stdio: ["pipe", "pipe", "pipe"],
  })

  let buf = ""
  const waiters = new Map()
  let seq = 1
  let closed = false

  const failAll = err => {
    for (const [, w] of waiters) {
      clearTimeout(w.timer)
      w.reject(err)
    }
    waiters.clear()
  }

  child.stdout?.on("data", chunk => {
    buf += chunk.toString("utf8")
    let nl
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (Object.hasOwn(msg, "id") && waiters.has(msg.id)) {
        const w = waiters.get(msg.id)
        waiters.delete(msg.id)
        clearTimeout(w.timer)
        if (msg.error) w.reject(new Error(formatRpcError(msg.error)))
        else w.resolve(msg.result)
      }
    }
  })

  let stderrText = ""
  child.stderr?.on("data", chunk => { stderrText += chunk.toString("utf8") })
  child.on("close", () => {
    closed = true
    failAll(new Error(stderrText.trim() || "opencode acp exited unexpectedly"))
  })
  child.on("error", err => {
    closed = true
    failAll(err)
  })

  const rpc = (method, params) => {
    if (closed) return Promise.reject(new Error("opencode acp closed"))
    const id = seq++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        reject(new Error(`opencode acp ${method} timed out`))
      }, timeoutMs)
      timer.unref?.()
      waiters.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      } catch (err) {
        waiters.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  try {
    await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "magpie-opencode-acp", version: "0.1.0" },
    })
    const created = await rpc("session/new", { cwd: workDir, mcpServers: [] })
    const sessionId = created.sessionId
    const configOptions = created.configOptions || []
    const modelOpt = configOptions.find(o => o.id === "model")
    const rawOptions = Array.isArray(modelOpt?.options) ? modelOpt.options : []
    const googleModels = rawOptions.filter(o => typeof o.value === "string" && o.value.startsWith(GOOGLE_PLAN_PREFIX))

    const models = []
    for (const opt of googleModels) {
      const acpId = opt.value
      const shortId = acpId.slice(GOOGLE_PLAN_PREFIX.length)
      let efforts = []
      let defaultEffort = "default"
      try {
        const setRes = await rpc("session/set_config_option", {
          sessionId,
          configId: "model",
          value: acpId,
        })
        const effortOpt = (setRes?.configOptions || []).find(o => o.id === "effort" || o.category === "thought_level")
        if (effortOpt && Array.isArray(effortOpt.options)) {
          efforts = effortOpt.options
            .map(e => String(e.value || "").toLowerCase())
            .filter(v => v && v !== "default")
          if (effortOpt.currentValue && effortOpt.currentValue !== "default") {
            defaultEffort = String(effortOpt.currentValue).toLowerCase()
          } else if (efforts.includes("high")) {
            defaultEffort = "high"
          } else if (efforts.length) {
            defaultEffort = efforts[efforts.length - 1]
          }
        }
      } catch {}
      models.push({
        id: shortId,
        acpId,
        name: cleanModelName(opt.name, shortId),
        efforts,
        defaultEffort,
      })
    }

    await rpc("session/delete", { sessionId }).catch(() => {})
    return models
  } finally {
    try { child.stdin.end() } catch {}
    await killProcessTree(child.pid)
    await removeDirSafe(workDir)
  }
}

export function catalogCachePath() {
  if (process.env.OPENCODE_ACP_CATALOG_CACHE) {
    return process.env.OPENCODE_ACP_CATALOG_CACHE
  }
  const base = process.platform === "win32"
    ? (process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"))
    : (process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"))
  return path.join(base, "magpie", "opencode-acp-catalog.json")
}

const CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000

export function readCachedCatalog() {
  try {
    const raw = fs.readFileSync(catalogCachePath(), "utf8")
    const parsed = JSON.parse(raw)
    if (
      parsed?.version === 1 &&
      typeof parsed.fetchedAt === "number" &&
      Date.now() - parsed.fetchedAt <= CATALOG_CACHE_TTL_MS &&
      Array.isArray(parsed?.models) &&
      parsed.models.length > 0
    ) {
      return parsed
    }
  } catch {}
  return null
}

export function writeCachedCatalog(models, email = "") {
  try {
    const file = catalogCachePath()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      fetchedAt: Date.now(),
      email,
      models,
    }, null, 2), { mode: 0o600 })
  } catch {}
}
