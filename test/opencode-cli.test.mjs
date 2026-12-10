import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  applySystemProxyEnv,
  cleanModelName,
  createIsolatedWorkspace,
  FALLBACK_MODELS,
  formatRpcError,
  parseAuthList,
  parseWinSystemProxy,
  removeDirSafe,
  removeDirSyncSafe,
  resolveCmdShim,
  stripAnsi,
} from "../lib/opencode-cli.mjs"
import opencode2Default, { fieldsOf, packageOf, pluginsOf, setup } from "../opencode2.mjs"
import * as opencodeV1 from "../opencode.mjs"

describe("lib/opencode-cli.mjs & opencode2.mjs", () => {
  it("strips ANSI codes, cleans model names, and formats JSON-RPC errors with data payloads", () => {
    assert.equal(stripAnsi("\x1b[32mGoogle AI Plan\x1b[0m"), "Google AI Plan")
    assert.equal(cleanModelName("Google AI Plan / Gemini 4 Neon", "gemini-4-neon"), "Gemini 4 Neon")
    assert.equal(cleanModelName("Gemini 4 Carbon", "gemini-4-carbon"), "Gemini 4 Carbon")
    assert.equal(cleanModelName("", "gemini-4-hydrogen"), "gemini-4-hydrogen")

    assert.equal(
      formatRpcError({
        code: -32603,
        message: "Internal error",
        data: { message: "RESOURCE_EXHAUSTED: quota exceeded" },
      }),
      "Internal error: RESOURCE_EXHAUSTED: quota exceeded",
    )
    assert.equal(
      formatRpcError({
        code: -32603,
        message: "Internal error",
        data: "Authentication required",
      }),
      "Internal error: Authentication required",
    )
    assert.equal(
      formatRpcError({
        code: -32600,
        message: "Duplicate error",
        data: { details: "Duplicate error" },
      }),
      "Duplicate error",
    )
    assert.equal(FALLBACK_MODELS.length, 5)
  })

  it("parses opencode auth list output accurately", () => {
    const sample = [
      "\x1b[90m┌  Credentials\x1b[0m",
      "│",
      "●  Google AI Plan (user@example.com) oauth stored",
      "●  OpenAI api stored",
      "└",
    ].join("\n")

    const parsed = parseAuthList(sample)
    assert.equal(parsed.signedIn, true)
    assert.equal(parsed.email, "user@example.com")
    assert.equal(parsed.entries.length, 2)
    assert.equal(parsed.entries[0].isGooglePlan, true)

    const empty = parseAuthList("┌ Credentials\n│ No credentials configured\n│ No credentials stored\n└")
    assert.equal(empty.signedIn, false)
    assert.equal(empty.email, "")
  })

  it("parses Windows WinINET system proxy settings and injects proxy env without clobbering user env", () => {
    const regSingle = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      "    ProxyEnable    REG_DWORD    0x1",
      "    ProxyServer    REG_SZ    127.0.0.1:7897",
    ].join("\r\n")
    const parsedSingle = parseWinSystemProxy(regSingle)
    assert.deepEqual(parsedSingle, {
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "127.0.0.1,localhost,::1",
    })

    const regDisabled = regSingle.replace("0x1", "0x0")
    assert.equal(parseWinSystemProxy(regDisabled), null)

    const regMulti = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      "    ProxyEnable    REG_DWORD    1",
      "    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:1080",
    ].join("\n")
    assert.deepEqual(parseWinSystemProxy(regMulti), {
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7891",
      noProxy: "127.0.0.1,localhost,::1",
    })

    const injected = applySystemProxyEnv({ PATH: "/bin" }, parsedSingle)
    assert.equal(injected.HTTPS_PROXY, "http://127.0.0.1:7897")
    assert.equal(injected.HTTP_PROXY, "http://127.0.0.1:7897")
    assert.equal(injected.NO_PROXY, "127.0.0.1,localhost,::1")

    const preserved = { HTTPS_PROXY: "http://custom:9999" }
    assert.equal(applySystemProxyEnv(preserved, parsedSingle), preserved)

    const optedOut = { OPENCODE_ACP_NO_SYSTEM_PROXY: "1" }
    assert.equal(applySystemProxyEnv(optedOut, parsedSingle), optedOut)
  })

  it("resolves Windows .cmd shims when target opencode.exe exists", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oc-shim-test-"))
    try {
      const targetDir = path.join(tmp, "node_modules", "opencode-win32-x64", "bin")
      fs.mkdirSync(targetDir, { recursive: true })
      const fakeExe = path.join(targetDir, "opencode.exe")
      fs.writeFileSync(fakeExe, "MZ")
      const shim = path.join(tmp, "opencode.cmd")
      fs.writeFileSync(shim, `@ECHO off\r\n"%~dp0\\node_modules\\opencode-win32-x64\\bin\\opencode.exe" %*\r\n`)

      if (process.platform === "win32") {
        assert.equal(path.normalize(resolveCmdShim(shim)), path.normalize(fakeExe))
      } else {
        assert.equal(resolveCmdShim(shim), shim)
      }
    } finally {
      removeDirSyncSafe(tmp)
    }
    assert.equal(fs.existsSync(tmp), false)
  })

  it("creates isolated workspaces with strict tool sandboxing and cleans them up asynchronously", async () => {
    const dir = createIsolatedWorkspace("Custom system instructions")
    try {
      const cfgPath = path.join(dir, "opencode.json")
      assert.equal(fs.existsSync(cfgPath), true)
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"))
      assert.deepEqual(cfg.permission, {
        "*": "deny",
        "bridge*": "allow",
      })
      assert.equal(cfg.skills, false)
      assert.equal(cfg.agent.build.prompt, "Custom system instructions")
    } finally {
      await removeDirSafe(dir)
    }
    assert.equal(fs.existsSync(dir), false)
  })

  it("exposes a valid OpenCode 1.x/2.x & Magpie plugin surface via opencode.mjs and opencode2.mjs", async () => {
    assert.equal(opencode2Default.id, "magpie-opencode-acp-auth")
    const fns = pluginsOf(opencodeV1)
    assert.equal(fns.length, 1)
    assert.equal(packageOf("@ai-sdk/anthropic"), "aisdk:@ai-sdk/anthropic@ai-v6")
    assert.equal(fieldsOf([]), undefined)

    const updatedMethods = []
    const addedProviders = []
    const sdkHooks = []
    const teardown = await setup({
      directory: process.cwd(),
      worktree: process.cwd(),
      integration: {
        transform: async fn => {
          fn({
            update: () => {},
            method: {
              update: spec => updatedMethods.push(spec),
            },
          })
        },
        connection: { active: async () => undefined },
      },
      credential: {
        get: async () => undefined,
        set: async () => {},
      },
      provider: {
        transform: async fn => {
          fn({
            add: spec => addedProviders.push(spec),
          })
        },
        reload: async () => {},
      },
      aisdk: {
        hook: async (name, fn, opts) => {
          sdkHooks.push({ name, fn, opts })
        },
      },
    })
    assert.equal(typeof teardown, "function")
    assert.equal(updatedMethods.length, 1)
    assert.equal(updatedMethods[0].integrationID, "opencode-acp")
    assert.equal(addedProviders.length, 1)
    assert.equal(addedProviders[0].info.id, "opencode-acp")
    assert.equal(sdkHooks.length, 1)
    assert.equal(sdkHooks[0].opts.providerID, "opencode-acp")
    teardown()
  })
})
