#!/usr/bin/env node
/**
 * Start a conversation in OpenCode Projects Studio from the command line.
 *
 * Calls Studio's loopback `/handoff` endpoint, which opens a new conversation
 * in the target project, sends the prompt and returns its session id. If Studio
 * is not running (the endpoint is unreachable or has no window), falls back to
 * creating the session and queueing the prompt through the OpenCode API, so the
 * conversation is still there when Studio opens next.
 *
 * Usage:
 *   studio-handoff --to DIR [--title TITLE] [--background] [--prompt TEXT]
 *                  [--prompt-file FILE] [--model PROVIDER/MODEL[#VARIANT]]
 *                  [--json] [--no-fallback] [--prompt...]
 */
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"

const DEFAULT_ENDPOINT = process.env.STUDIO_HANDOFF_ENDPOINT || "http://127.0.0.1:45998"
const WAIT_MS = Number(process.env.STUDIO_HANDOFF_WAIT_MS || 45_000)

function usage() {
  console.log(`Usage: studio-handoff --to DIR [options] [prompt...]

Start a new conversation in OpenCode Projects Studio.

Options:
  --to, --directory DIR    target project directory (required)
  --title TITLE            conversation title
  --background             start without raising Studio or switching the view
  --prompt TEXT            prompt text (may also be given as positional args)
  --prompt-file FILE       read the prompt from FILE ("-" for stdin)
  --model PROVIDER/ID[#V]  model to start the conversation on
  --endpoint URL           Studio loopback endpoint (default ${DEFAULT_ENDPOINT})
  --json                   print the full result as JSON
  --no-fallback            fail instead of falling back to the OpenCode API
  -h, --help               show this help

Environment:
  STUDIO_HANDOFF_ENDPOINT  overrides --endpoint
  STUDIO_HANDOFF_WAIT_MS   handoff wait timeout in ms (default 45000)
  OPENCODE_BIN             opencode executable for the fallback (default opencode)
`)
}

function fail(message) {
  console.error(`studio-handoff: ${message}`)
  process.exit(1)
}

function parseArguments(argv) {
  const options = { background: false, json: false, fallback: true, promptParts: [] }
  const take = (index, flag) => {
    if (index + 1 >= argv.length) fail(`${flag} requires a value`)
    return argv[index + 1]
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case "-h":
      case "--help":
        usage()
        process.exit(0)
        break
      case "--to":
      case "--directory":
        options.directory = take(i, arg)
        i++
        break
      case "--title":
        options.title = take(i, arg)
        i++
        break
      case "--background":
        options.background = true
        break
      case "--prompt":
      case "-p":
        options.promptParts.push(take(i, arg))
        i++
        break
      case "--prompt-file":
        options.promptFile = take(i, arg)
        i++
        break
      case "--model":
        options.model = take(i, arg)
        i++
        break
      case "--endpoint":
        options.endpoint = take(i, arg)
        i++
        break
      case "--json":
        options.json = true
        break
      case "--no-fallback":
        options.fallback = false
        break
      default:
        if (arg.startsWith("-")) fail(`unknown option ${arg} (try --help)`)
        options.promptParts.push(arg)
        break
    }
  }
  if (!options.directory) fail("--to DIR is required (try --help)")
  options.directory = path.resolve(options.directory)
  if (!fs.existsSync(options.directory) || !fs.statSync(options.directory).isDirectory()) {
    fail(`not a directory: ${options.directory}`)
  }
  if (options.promptFile !== undefined) {
    try {
      options.promptFromFile =
        options.promptFile === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(options.promptFile, "utf8")
    } catch (error) {
      fail(`could not read prompt file ${options.promptFile}: ${error.message}`)
    }
  }
  let prompt = options.promptParts.join(" ")
  if (options.promptFromFile !== undefined) {
    prompt = prompt.trim() ? `${options.promptFromFile.trimEnd()}\n\n${prompt}` : options.promptFromFile
  }
  options.prompt = prompt
  options.endpoint = (options.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, "")
  if (options.model) options.model = parseModel(options.model)
  return options
}

/** `provider/id[#variant]` → the model ref the API uses. */
function parseModel(value) {
  const match = /^([^/#]+)\/(.+?)(?:#([^#]+))?$/.exec(value.trim())
  if (!match) fail(`invalid model ${value} (expected PROVIDER/MODEL[#VARIANT])`)
  const model = { providerID: match[1], id: match[2] }
  if (match[3]) model.variant = match[3]
  return model
}

async function handOffToStudio(options, payload) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), WAIT_MS)
  try {
    const response = await fetch(`${options.endpoint}/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const text = await response.text()
    let body = null
    try {
      body = JSON.parse(text)
    } catch {
      /* non-JSON reply */
    }
    if (response.status === 503 && options.fallback) {
      return { fallback: true, reason: body?.error || "studio unavailable" }
    }
    if (!response.ok || !body?.sessionID) {
      const error = body?.error || text.trim() || `HTTP ${response.status}`
      throw new Error(`Studio handoff failed: ${error}`)
    }
    return {
      result: {
        ok: true,
        sessionID: body.sessionID,
        directory: body.directory || options.directory,
        ...(options.title ? { title: options.title } : {}),
        via: "studio",
        ...(body.warning ? { warning: body.warning } : {}),
      },
    }
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(`Studio handoff timed out after ${WAIT_MS} ms`)
    if (options.fallback && error instanceof TypeError) {
      return { fallback: true, reason: error.message }
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** Run `opencode api METHOD PATH [-d JSON]` in the target directory. */
function opencodeApi(directory, method, route, body) {
  const bin = process.env.OPENCODE_BIN || "opencode"
  const args = ["api", method, route]
  if (body !== undefined) args.push("-d", JSON.stringify(body))
  const run = spawnSync(bin, args, { cwd: directory, encoding: "utf8", env: process.env })
  if (run.error) throw new Error(`could not run ${bin}: ${run.error.message}`)
  if (run.status !== 0) {
    const detail = (run.stderr || run.stdout || "").trim()
    throw new Error(detail || `${bin} api exited with status ${run.status}`)
  }
  const output = run.stdout.trim()
  try {
    return JSON.parse(output)
  } catch {
    const start = output.indexOf("{")
    const end = output.lastIndexOf("}")
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(output.slice(start, end + 1))
      } catch {
        /* fall through */
      }
    }
    throw new Error(`unexpected opencode api output: ${output.slice(0, 200)}`)
  }
}

function fallbackThroughOpencode(options, reason) {
  const directory = options.directory
  console.error(`studio-handoff: Studio unavailable (${reason}); creating the session through opencode`)
  const body = { location: { directory } }
  if (options.title) body.title = options.title
  if (options.model) body.model = options.model
  const created = opencodeApi(directory, "POST", "/api/session", body)
  const sessionID = created?.data?.id
  if (typeof sessionID !== "string" || !/^ses_[A-Za-z0-9_-]+$/.test(sessionID)) {
    throw new Error(`opencode did not return a session id: ${JSON.stringify(created).slice(0, 200)}`)
  }
  let warning
  if (options.prompt.trim()) {
    try {
      opencodeApi(directory, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
        text: options.prompt,
      })
    } catch (error) {
      warning = `prompt could not be sent: ${error.message}`
      console.error(`studio-handoff: ${warning}`)
    }
  }
  return {
    ok: true,
    sessionID,
    directory,
    ...(options.title ? { title: options.title } : {}),
    via: "opencode-api",
    ...(warning ? { warning } : {}),
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const payload = { directory: options.directory, text: options.prompt }
  if (options.title) payload.title = options.title
  if (options.background) payload.background = true
  if (options.model) payload.model = options.model

  const attempt = await handOffToStudio(options, payload)
  const result = attempt.fallback ? fallbackThroughOpencode(options, attempt.reason) : attempt.result
  if (options.json) console.log(JSON.stringify(result))
  else {
    console.log(result.sessionID)
    if (result.warning) console.error(`studio-handoff: ${result.warning}`)
  }
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)))
