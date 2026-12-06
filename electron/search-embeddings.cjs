/**
 * Host for the embedding worker.
 *
 * The model itself lives in `search-embed-worker.mjs`; this side owns its
 * lifetime, the request/response plumbing and the failure policy. Everything
 * here is optional: when the worker cannot start — no model cached and no
 * network to fetch it, an unsupported platform, `SEARCH_EMBED=0` — the service
 * keeps serving BM25 and `/health` says why vectors are missing.
 *
 * Requests are answered in order and one at a time. The backfill host sends a
 * batch, waits for it, writes the vectors and only then sends the next, which
 * is what bounds the queue: a query never waits behind more than the batch in
 * flight.
 */
const { Worker } = require("node:worker_threads")
const { join } = require("node:path")
const { homedir } = require("node:os")

/** How long a single batch may take before the caller is told it failed. */
const REQUEST_TIMEOUT_MS = 30_000
/** A first run downloads the model, so loading gets a wider window. */
const LOAD_TIMEOUT_MS = 180_000
/** Restarts after an unexpected worker death, before giving up for good. */
const MAX_RESTARTS = 3

function settings() {
  const off = /^(0|off|false|no)$/i.test(process.env.SEARCH_EMBED ?? "")
  return {
    enabled: !off,
    model: process.env.SEARCH_EMBED_MODEL?.trim() || "Xenova/bge-small-en-v1.5",
    dtype: process.env.SEARCH_EMBED_DTYPE?.trim() || "q8",
    threads: Math.max(1, Number(process.env.SEARCH_EMBED_THREADS ?? 4) || 4),
    maxChars: Math.max(200, Number(process.env.SEARCH_EMBED_MAX_CHARS ?? 1000) || 1000),
    cacheDir:
      process.env.SEARCH_EMBED_CACHE?.trim() ||
      join(homedir(), ".cache", "opencode-projects-studio", "embeddings"),
  }
}

const config = settings()

let worker = null
let ready = false
let stopped = true
let dims = 0
let model = config.model
let error = null
let seq = 0
let restarts = 0
let restartTimer = null
/** Pending `start()` call, if the model is still loading. */
let starting = null
/** Callbacks waiting on the first successful load. */
let loadWaiters = []
/** In-flight requests, keyed by their sequence number. */
const waiting = new Map()

function status() {
  return { enabled: config.enabled, ready, model, dims, error, pending: waiting.size }
}

function settleLoad(ok, value) {
  const waiters = loadWaiters
  loadWaiters = []
  for (const waiter of waiters) {
    clearTimeout(waiter.timer)
    if (ok) waiter.resolve(value)
    else waiter.reject(value)
  }
}

function failAll(reason) {
  for (const [, entry] of waiting) {
    clearTimeout(entry.timer)
    entry.reject(new Error(reason))
  }
  waiting.clear()
}

function scheduleRestart(reason) {
  if (stopped || !config.enabled || restarts >= MAX_RESTARTS) return
  restarts += 1
  const delay = 5_000 * restarts
  console.warn(`[search] embedding worker stopped (${reason}); restart ${restarts}/${MAX_RESTARTS} in ${delay}ms`)
  restartTimer = setTimeout(() => {
    restartTimer = null
    start().catch((cause) => console.warn("[search] embedding worker restart failed:", cause?.message ?? cause))
  }, delay)
  restartTimer.unref?.()
}

function spawn() {
  const child = new Worker(join(__dirname, "search-embed-worker.mjs"), {
    workerData: {
      model: config.model,
      dtype: config.dtype,
      threads: config.threads,
      cacheDir: config.cacheDir,
      maxChars: config.maxChars,
    },
  })

  child.on("message", (message) => {
    if (!message || typeof message !== "object") return

    if (message.type === "ready") {
      ready = true
      dims = message.dims
      model = message.model
      error = null
      restarts = 0
      console.log(`[search] embeddings ready: ${model} (${dims} dims, ${config.dtype}, ${config.threads} threads)`)
      settleLoad(true, status())
      return
    }

    // A load failure is reported with id 0: nothing was asked for, the model
    // itself did not come up.
    if (message.type === "failed" && !message.id) {
      error = message.error ?? "embedding model failed to load"
      console.warn("[search] embeddings unavailable:", error)
      const dead = worker
      worker = null
      ready = false
      dead?.terminate().catch(() => {})
      settleLoad(false, new Error(error))
      return
    }

    const entry = waiting.get(message.id)
    if (!entry) return
    waiting.delete(message.id)
    clearTimeout(entry.timer)
    if (message.type === "vectors") {
      entry.resolve({ vectors: new Float32Array(message.buffer), dims: message.dims, count: message.count })
    } else {
      entry.reject(new Error(message.error ?? "embedding failed"))
    }
  })

  child.on("error", (cause) => {
    error = String(cause?.message ?? cause)
    console.warn("[search] embedding worker error:", error)
  })

  child.on("exit", (code) => {
    worker = null
    ready = false
    failAll("embedding worker exited")
    settleLoad(false, new Error(error ?? `embedding worker exited (${code})`))
    if (!stopped) scheduleRestart(`exit ${code}`)
  })

  return child
}

/**
 * Start the worker and resolve once the model is loaded. Idempotent: concurrent
 * callers share one start, and a running worker resolves immediately.
 */
function start() {
  if (!config.enabled) return Promise.resolve(status())
  if (ready && worker) return Promise.resolve(status())
  if (starting) return starting

  stopped = false
  const pending = new Promise((resolve, reject) => {
    const timer = setTimeout(() => settleLoad(false, new Error("embedding model did not load in time")), LOAD_TIMEOUT_MS)
    loadWaiters.push({
      resolve: (value) => {
        starting = null
        resolve(value)
      },
      reject: (cause) => {
        starting = null
        reject(cause)
      },
      timer,
    })
  })
  starting = pending
  if (!worker) worker = spawn()
  return pending
}

/** Embed a batch of texts. Rejects when vectors are unavailable or too slow. */
function embed(texts) {
  if (!ready || !worker) return Promise.reject(new Error("embedding model not ready"))
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error("embedding request timed out"))
    }, REQUEST_TIMEOUT_MS)
    waiting.set(id, { resolve, reject, timer })
    try {
      worker.postMessage({ type: "embed", id, texts })
    } catch (cause) {
      waiting.delete(id)
      clearTimeout(timer)
      reject(cause)
    }
  })
}

async function stop() {
  stopped = true
  if (restartTimer) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  settleLoad(false, new Error("embedding worker stopped"))
  failAll("embedding worker stopped")
  const child = worker
  worker = null
  ready = false
  if (child) await child.terminate().catch(() => {})
}

module.exports = { start, stop, embed, status, settings }
