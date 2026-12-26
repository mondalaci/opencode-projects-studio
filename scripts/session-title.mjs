/**
 * Node-side model calls for conversation titles.
 *
 * Used by the desktop Studio's retitle action and, through the local plugin,
 * by opencode itself. Reuses the provider credential already stored by opencode
 * (`~/.local/share/opencode/auth.json`) and the title model configured in
 * `~/.config/opencode/retitle.json` (defaulting to the same DeepSeek Flash the
 * opencode title agent uses).
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  DEFAULT_TITLE_MODEL,
  assessmentMessages,
  generationMessages,
  normalizeAssessment,
  normalizeGeneratedTitle,
  openRouterModel,
  parseTitleJson,
} from "./session-title-core.mjs"

const DEFAULT_URL = "https://openrouter.ai/api/v1/chat/completions"
const DEFAULT_TIMEOUT_MS = 20_000

function homeOf(env) {
  return env.HOME || os.homedir()
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function loadTitleSettings(env = process.env) {
  const home = homeOf(env)
  const configFile = env.OPENCODE_RETITLE_CONFIG || path.join(home, ".config", "opencode", "retitle.json")
  const config = readJson(configFile)
  const dataHome = env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share")
  const auth = readJson(path.join(dataHome, "opencode", "auth.json"))

  const configuredKey = typeof config.apiKey === "string" ? config.apiKey.trim() : ""
  const envKey = typeof env.OPENROUTER_API_KEY === "string" ? env.OPENROUTER_API_KEY.trim() : ""
  const storedKey =
    auth.openrouter && typeof auth.openrouter === "object" && typeof auth.openrouter.key === "string"
      ? auth.openrouter.key.trim()
      : ""
  const apiKey = configuredKey || envKey || storedKey
  if (!apiKey) {
    throw new Error(
      "No OpenRouter key for title generation. Connect OpenRouter in opencode, set OPENROUTER_API_KEY, or put one in ~/.config/opencode/retitle.json.",
    )
  }

  const modelSpec = typeof config.model === "string" && config.model.trim() ? config.model.trim() : DEFAULT_TITLE_MODEL
  const model = openRouterModel(modelSpec)
  if (!model) throw new Error("Title model is empty.")
  const requestedTimeout = Number(config.timeoutMs)
  return {
    url: typeof config.url === "string" && config.url.trim() ? config.url.trim() : DEFAULT_URL,
    model,
    apiKey,
    timeoutMs: Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : DEFAULT_TIMEOUT_MS,
  }
}

function messageText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && typeof part.text === "string") return part.text
        return ""
      })
      .join("")
  }
  return ""
}

export async function callTitleJson(messages, options = {}) {
  const settings = options.settings ?? loadTitleSettings(options.env)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable for title generation.")
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : settings.timeoutMs

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("Title model timed out")), timeoutMs)
  const parentSignal = options.signal
  const forwardAbort = () => controller.abort(parentSignal?.reason)
  if (parentSignal) {
    if (parentSignal.aborted) forwardAbort()
    else parentSignal.addEventListener("abort", forwardAbort, { once: true })
  }
  try {
    const response = await fetchImpl(settings.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model,
        messages,
        temperature: 0.2,
        // DeepSeek Flash spends reasoning tokens inside this budget; 400 was
        // enough for a short prompt but could be exhausted by a full transcript,
        // returning an empty content string with finish_reason "length".
        max_tokens: 2000,
        provider: { zdr: true, data_collection: "deny" },
      }),
      signal: controller.signal,
    })
    const bodyText = await response.text().catch(() => "")
    if (!response.ok) {
      throw new Error(`Title model HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`)
    }
    let body
    try {
      body = JSON.parse(bodyText)
    } catch {
      throw new Error("Title model returned invalid JSON.")
    }
    const content = messageText(body?.choices?.[0]?.message?.content)
    if (!content.trim()) throw new Error("Title model returned an empty answer.")
    return parseTitleJson(content)
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener("abort", forwardAbort)
  }
}

export async function assessTitle({ title, firstPrompt, ...options }) {
  const raw = await callTitleJson(assessmentMessages({ title, firstPrompt }), options)
  return normalizeAssessment(raw)
}

export async function generateTitle({
  currentTitle = "",
  firstPrompt = "",
  transcript = "",
  readyGate = true,
  ...options
}) {
  const raw = await callTitleJson(
    generationMessages({ currentTitle, firstPrompt, transcript, readyGate }),
    options,
  )
  const title = normalizeGeneratedTitle(raw)
  if (!readyGate) {
    if (!title) throw new Error("Title model returned no usable title.")
    return { ready: true, title }
  }
  const ready = raw?.ready === true ? true : raw?.ready === false ? false : Boolean(title)
  if (!ready) return { ready: false, title: "" }
  if (!title) throw new Error("Title model returned no usable title.")
  return { ready: true, title }
}

export { DEFAULT_TITLE_MODEL }
