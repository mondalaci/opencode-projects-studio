/**
 * The loopback endpoint behind the web chat's status dots, the launcher's
 * handoff, and the panel's jump to a conversation.
 *
 * A browser tab cannot be reached, so it pushes: it POSTs a small JSON report
 * (`/status`) whenever its conversations change, on a heartbeat, and once more
 * as a beacon as it unloads. This server is the receiving half — it validates
 * what arrives, remembers the newest report per tab and hands the whole picture
 * to whoever is listening (the main process, which forwards it to the renderer).
 *
 * `/focus` is the other direction for a conversation that already exists: a
 * local caller such as the Cinnamon panel posts `?session=<id>`, the main
 * process raises the window, and the renderer opens that conversation. It is the
 * same path a notification click takes.
 *
 * `/handoff` is the same idea in the other direction: a local caller such as
 * x11launch asks for a new conversation, and the main process turns that into a
 * conversation in the window. It takes either its arguments in the query string
 * (`?directory=…&query=…`), so a text-only caller can send the typed text
 * through `%s` without pasting it into a shell, or a JSON body carrying pictures
 * as well — a prompt whose images sit between its words, not in a strip. A body
 * may name a model too (`model: {providerID, id, variant?}`); without one the
 * new conversation starts on the model the app would start any new conversation
 * on, and a variant names the reasoning effort that model should run at. An
 * optional `title` names the conversation. The reply carries the new
 * `sessionID` once the renderer has created it, so a caller can link to or
 * follow that conversation; a failed creation answers with a non-2xx status and
 * an `error` instead of pretending the request landed.
 *
 * `/models` answers a caller that wants to offer those models itself: the ones
 * starred in the picker, with the names the catalogue gives them and the
 * variant ids each model offers as its effort levels, plus the model a new
 * conversation starts on when none is named. The list lives in the renderer's
 * `localStorage`, so the window publishes it (`publishModels`) and this endpoint
 * is only the way another program reads it.
 *
 * Freshness is decided here rather than in the renderer: a tab that crashes
 * never sends its beacon, so a report older than `EXPIRY_MS` is dropped. The
 * heartbeat is throttled by browsers to about once a minute in a hidden tab, so
 * the expiry is comfortably longer than that — otherwise a background turn would
 * lose its dot.
 *
 * The port is fixed and part of the agreement with the web app, which hard-codes
 * it (`src/stores/studio.ts` there). If it is taken, the endpoint is simply
 * unavailable: falling back to an ephemeral port would leave the web app posting
 * into nothing, which is harder to notice than a logged warning.
 */
const http = require("node:http")
const path = require("node:path")

/** Must match `ENDPOINT` in the web app's `src/stores/studio.ts`. */
const PREFERRED_PORT = 45998

/**
 * How long a tab's report stays live without an update. Browsers throttle a
 * hidden tab's timers to roughly once a minute, so this is several heartbeats:
 * long enough that a background turn never flickers, short enough that a killed
 * tab does not leave a dot standing for minutes.
 */
const EXPIRY_MS = 150_000

/** How often stale tabs are swept out, with no report needed to trigger it. */
const SWEEP_MS = 15_000

/** A report larger than this is not one of ours; refuse it rather than read it. */
const MAX_BYTES = 64 * 1024

/** How many conversations one tab may report, and how long its strings may be. */
const MAX_CONVERSATIONS = 40
const MAX_TITLE = 200
const MAX_REASON = 80
const MAX_URL = 500

/** How many starred models may be published, and how long a name may be. */
const MAX_FAVORITES = 200
const MAX_VARIANTS = 32
const MAX_PROVIDER_ID = 120
const MAX_MODEL_ID = 200
const MAX_MODEL_NAME = 120
const MAX_VARIANT_ID = 80

/** A session id the studio can open: `ses_` and URL-safe characters. */
const SESSION_ID = /^ses_[A-Za-z0-9_-]+$/

function isSessionID(value) {
  return typeof value === "string" && SESSION_ID.test(value)
}

const STATE_ORDER = ["blocked", "working", "done", "idle"]

/**
 * How long a handed-off prompt may be. Longer than any prompt a launcher window
 * is meant to carry, and far shorter than a body this endpoint would buffer.
 */
const MAX_QUERY = 8_000

/**
 * What a picture-bearing handoff may weigh.
 *
 * The bytes travel as base64 inside JSON — the launcher has no other channel to
 * this process — and the opencode prompt accepts 20 MB per file after decoding,
 * so the body cap is set above a few full-size photos and far below a stream
 * that would exhaust memory.
 */
const MAX_HANDOFF_BYTES = 32 * 1024 * 1024
const MAX_HANDOFF_FILES = 12
const MAX_DATA_URL = 20 * 1024 * 1024

function isState(value) {
  return typeof value === "string" && STATE_ORDER.includes(value)
}

/** A string off the wire, trimmed to length, or undefined when unusable. */
function text(value, limit) {
  return typeof value === "string" && value ? value.slice(0, limit) : undefined
}

/** One picture a handoff carries, or undefined when it is not shaped like one. */
function handoffFile(raw, query) {
  if (!raw || typeof raw !== "object") return undefined
  if (typeof raw.dataUrl !== "string" || !raw.dataUrl.startsWith("data:")) return undefined
  if (raw.dataUrl.length > MAX_DATA_URL) return undefined
  const mime = text(raw.mime, 200)
  if (!mime) return undefined
  const file = {
    mime,
    name: text(raw.name, 260),
    dataUrl: raw.dataUrl,
  }
  const mention = raw.mention
  if (
    mention &&
    typeof mention === "object" &&
    Number.isInteger(mention.start) &&
    Number.isInteger(mention.end) &&
    mention.start >= 0 &&
    mention.end >= mention.start &&
    mention.end <= query.length &&
    typeof mention.text === "string" &&
    query.slice(mention.start, mention.end) === mention.text
  ) {
    file.mention = { start: mention.start, end: mention.end, text: mention.text }
  }
  return file
}

/**
 * The handoff request: where the conversation should live, what it should be
 * called and what it should say. A directory is required — a handoff with
 * nowhere to go is a mistake, not a request to use whatever is open — while an
 * empty query is fine, meaning "just open a new conversation there". `title`
 * names the new conversation when the caller has a purpose for it.
 *
 * The query string is the older, text-only form. A JSON body supersedes it and
 * adds the pictures, each anchored into the text by its mention.
 *
 * `background: true` (or `?background=1`) asks for a prompt that does not take
 * the screen: the window is not raised and the renderer does not move the studio
 * off the conversation it is showing, so a caller can hand something over while
 * the reader keeps working. The flag travels with the request; everything else
 * about it is unchanged.
 *
 * A `model` names what the conversation should run on — the launcher's model
 * tag — and its optional `variant` the model's effort level. It is an identity,
 * not a preference: a model this server does not offer is the renderer's to
 * refuse (as is a variant the model does not offer), and a request without one
 * leaves the model to the app's own default. Only a JSON body can carry it; the
 * query-string form predates the tag and stays text-only.
 */
function readHandoff(url, body) {
  let directory = url.searchParams.get("directory")?.trim()
  let query = url.searchParams.get("query") ?? ""
  let title = url.searchParams.get("title")?.trim()
  let files
  let model
  let background = url.searchParams.get("background") === "1" || url.searchParams.get("background") === "true"
  if (body && typeof body === "object") {
    if (typeof body.directory === "string") directory = body.directory.trim()
    if (typeof body.text === "string") query = body.text
    if (typeof body.title === "string") title = body.title.trim()
    if (body.background === true) background = true
    model = handoffModel(body.model)
    if (Array.isArray(body.files)) {
      files = body.files
        .slice(0, MAX_HANDOFF_FILES)
        .map((raw) => handoffFile(raw, query))
        .filter(Boolean)
    }
  }
  const bounded = text(directory, MAX_URL)
  if (!bounded || !path.isAbsolute(bounded)) return null
  const sliced = query.slice(0, MAX_QUERY)
  const request = { directory: path.normalize(bounded), query: sliced }
  const boundedTitle = text(title, MAX_TITLE)
  if (boundedTitle) request.title = boundedTitle
  if (background) request.background = true
  if (model) request.model = model
  if (files?.length) {
    // Mentions were validated against the untrimmed query; trimming the tail
    // would invalidate only ranges that pointed past it, so rebuild them.
    request.files = files.map((file) => {
      if (!file.mention) return file
      const { start, end, text: token } = file.mention
      return end <= sliced.length && sliced.slice(start, end) === token ? file : { ...file, mention: undefined }
    })
  }
  return request
}

/**
 * The model a handoff names, or undefined when it names none.
 *
 * `providerID` and `id` are what opencode and the picker agree a model is; the
 * display name is deliberately not part of the request, so a caller cannot
 * rename a model into something else by accident.
 */
function handoffModel(raw) {
  if (!raw || typeof raw !== "object") return undefined
  const providerID = text(
    typeof raw.providerID === "string" ? raw.providerID.trim() : undefined,
    MAX_PROVIDER_ID,
  )
  const id = text(typeof raw.id === "string" ? raw.id.trim() : undefined, MAX_MODEL_ID)
  if (!providerID || !id) return undefined
  const variant = text(
    typeof raw.variant === "string" ? raw.variant.trim() : undefined,
    MAX_VARIANT_ID,
  )
  return variant ? { providerID, id, variant } : { providerID, id }
}

/** One model's effort levels as `/models` publishes them. */
function publishedVariants(raw) {
  const list = Array.isArray(raw) ? raw : []
  const seen = new Set()
  const variants = []
  for (const value of list) {
    const id = text(typeof value === "string" ? value.trim() : undefined, MAX_VARIANT_ID)
    if (!id || seen.has(id)) continue
    seen.add(id)
    variants.push(id)
    if (variants.length >= MAX_VARIANTS) break
  }
  return variants
}

/** One model as `/models` publishes it, or undefined when it is not one. */
function publishedModel(raw) {
  if (!raw || typeof raw !== "object") return undefined
  const providerID = text(
    typeof raw.providerID === "string" ? raw.providerID.trim() : undefined,
    MAX_PROVIDER_ID,
  )
  const id = text(typeof raw.id === "string" ? raw.id.trim() : undefined, MAX_MODEL_ID)
  if (!providerID || !id) return undefined
  const name = text(typeof raw.name === "string" ? raw.name.trim() : undefined, MAX_MODEL_NAME)
  const providerName = text(
    typeof raw.providerName === "string" ? raw.providerName.trim() : undefined,
    MAX_MODEL_NAME,
  )
  return {
    providerID,
    id,
    name: name ?? id,
    providerName: providerName ?? providerID,
    variants: publishedVariants(raw.variants),
  }
}

/** The published model list, bounded and deduplicated by identity. */
function normalizeModels(raw) {
  const list = Array.isArray(raw?.favorites) ? raw.favorites : []
  const seen = new Set()
  const favorites = []
  for (const entry of list.slice(0, MAX_FAVORITES)) {
    const model = publishedModel(entry)
    if (!model) continue
    const key = `${model.providerID}::${model.id}`
    if (seen.has(key)) continue
    seen.add(key)
    favorites.push(model)
  }
  return { at: Date.now(), favorites, default: publishedModel(raw?.default) ?? null }
}

/** Read a request body up to a limit, or reject when it runs past it. */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error("body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

/**
 * Keep the newest report per client, rejecting anything that is not shaped like
 * one. The endpoint is reachable by any process on this machine, so nothing that
 * arrives is trusted: a malformed report is dropped, and the fields that do
 * survive are bounded before they reach the attention policy.
 */
function createStatusServer({ port = PREFERRED_PORT, host = "127.0.0.1" } = {}) {
  /** client id → the last accepted report. */
  const clients = new Map()
  const listeners = new Set()
  const handoffListeners = new Set()
  const focusListeners = new Set()
  let server = null
  let sweepTimer = null
  /** The model list the window last published, or null before its first push. */
  let publishedModels = null

  /** Every live tab, newest first, as one payload. */
  function snapshot() {
    const now = Date.now()
    const live = [...clients.values()]
      .filter((report) => now - report.at <= EXPIRY_MS)
      .sort((a, b) => b.at - a.at)
    return { at: now, clients: live }
  }

  function emit() {
    const next = snapshot()
    for (const listener of listeners) {
      try {
        listener(next)
      } catch (error) {
        console.warn("[status] listener failed:", error?.message ?? error)
      }
    }
  }

  /** Fold a raw payload into the shape the attention policy consumes, or null when unusable. */
  function normalize(raw) {
    if (!raw || typeof raw !== "object") return null
    const client = text(raw.client, 64)
    if (!client) return null

    const url = text(raw.url, MAX_URL)
    const conversations = Array.isArray(raw.conversations) ? raw.conversations : []
    const cleaned = []
    for (const entry of conversations.slice(0, MAX_CONVERSATIONS)) {
      if (!entry || typeof entry !== "object") continue
      const id = text(entry.id, 128)
      if (!id || !isState(entry.state)) continue
      cleaned.push({
        id,
        title: text(entry.title, MAX_TITLE) ?? "Untitled",
        project: text(entry.project, MAX_URL) ?? "",
        state: entry.state,
        reason: text(entry.reason, MAX_REASON) ?? entry.state,
      })
    }

    return {
      client,
      url: url && /^https?:\/\//i.test(url) ? url : "",
      at: Date.now(),
      // The number of conversations the tab has open, with news or without, so
      // attention can say how much of the window it is describing.
      open: Number.isFinite(raw.open) && raw.open > 0 ? Math.min(Math.floor(raw.open), 999) : cleaned.length,
      // The state of the tab as a whole is recomputed here rather than trusted:
      // it must agree with the conversations the tab actually sent.
      state: worst(cleaned.map((conversation) => conversation.state)),
      conversations: cleaned,
    }
  }

  function worst(states) {
    let best = "idle"
    for (const state of states) {
      if (STATE_ORDER.indexOf(state) < STATE_ORDER.indexOf(best)) best = state
    }
    return best
  }

  function accept(raw) {
    const report = normalize(raw)
    if (!report) return false
    clients.set(report.client, report)
    emit()
    return true
  }

  /** Drop the tabs that stopped reporting, and the one that said goodbye. */
  function forget(client) {
    if (!clients.delete(client)) return
    emit()
  }

  function sweep() {
    const now = Date.now()
    let changed = false
    for (const [client, report] of clients) {
      if (now - report.at > EXPIRY_MS) {
        clients.delete(client)
        changed = true
      }
    }
    if (changed) emit()
  }

  function send(res, code, body, headers = {}) {
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      // The report comes from another origin (the web app's own), so the reply
      // has to say so. The body is text/plain on the way in, which keeps the
      // request simple, but a stricter client would preflight — answer that too.
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      // Chrome asks before letting a public page reach loopback; both apps are
      // local, but saying yes costs nothing and keeps a proxied deployment working.
      "Access-Control-Allow-Private-Network": "true",
      "Cache-Control": "no-store",
      ...headers,
    })
    res.end(body)
  }

  function handle(req, res) {
    const url = new URL(req.url || "/", `http://${host}`)

    if (req.method === "OPTIONS") {
      send(res, 204, "")
      return
    }
    if (url.pathname === "/focus") {
      // GET so a caller can be as simple as `curl` or a one-line opener; POST
      // is accepted for symmetry with the rest of the endpoint.
      if (req.method !== "GET" && req.method !== "POST") {
        send(res, 405, JSON.stringify({ error: "method not allowed" }))
        req.resume()
        return
      }
      // Nothing is read from the body; a POST may still carry one.
      req.resume()
      const session = url.searchParams.get("session")?.trim() ?? ""
      if (!isSessionID(session)) {
        send(res, 400, JSON.stringify({ error: "unusable session" }))
        return
      }
      for (const listener of focusListeners) {
        try {
          listener(session)
        } catch (error) {
          console.warn("[status] focus listener failed:", error?.message ?? error)
        }
      }
      send(res, 202, JSON.stringify({ ok: true, session }))
      return
    }
    if (url.pathname === "/models") {
      if (req.method !== "GET") {
        send(res, 405, JSON.stringify({ error: "method not allowed" }))
        req.resume()
        return
      }
      // Nothing is read from the body; the list was pushed by the window.
      req.resume()
      send(res, 200, JSON.stringify(publishedModels ?? normalizeModels(null)))
      return
    }
    if (url.pathname === "/handoff") {
      if (req.method !== "POST") {
        send(res, 405, JSON.stringify({ error: "method not allowed" }))
        // Nothing is read from the body, but the socket still has to be drained
        // before the answer is seen.
        req.resume()
        return
      }
      readBody(req, MAX_HANDOFF_BYTES)
        .then(async (buffer) => {
          let raw = null
          if (buffer.length) {
            try {
              raw = JSON.parse(buffer.toString("utf8"))
            } catch {
              send(res, 400, JSON.stringify({ error: "invalid handoff json" }))
              return
            }
          }
          const request = readHandoff(url, raw)
          if (!request) {
            send(res, 400, JSON.stringify({ error: "unusable handoff" }))
            return
          }
          const listeners = [...handoffListeners]
          if (!listeners.length) {
            send(res, 503, JSON.stringify({ ok: false, error: "studio unavailable" }))
            return
          }
          const results = []
          for (const listener of listeners) {
            try {
              results.push(await listener(request))
            } catch (error) {
              console.warn("[status] handoff listener failed:", error?.message ?? error)
              results.push({ error: error?.message ?? String(error) })
            }
          }
          const result = results.find((item) => item && typeof item === "object") ?? {}
          if (!isSessionID(result.sessionID)) {
            const reason = typeof result.error === "string" && result.error ? result.error : "handoff failed"
            send(
              res,
              result.unavailable ? 503 : 500,
              JSON.stringify({ ok: false, directory: request.directory, error: reason }),
            )
            return
          }
          const response = { ok: true, directory: request.directory, sessionID: result.sessionID }
          if (typeof result.warning === "string" && result.warning) response.warning = result.warning
          send(res, 202, JSON.stringify(response))
        })
        .catch((error) => {
          if (res.headersSent) return
          const tooLarge = error?.message === "body too large"
          send(res, tooLarge ? 413 : 400, JSON.stringify({ error: tooLarge ? "handoff too large" : "unreadable handoff" }))
        })
      return
    }
    if (url.pathname !== "/status") {
      send(res, 404, JSON.stringify({ error: "not found" }))
      return
    }
    if (req.method === "GET") {
      send(res, 200, JSON.stringify(snapshot()))
      return
    }
    if (req.method !== "POST") {
      send(res, 405, JSON.stringify({ error: "method not allowed" }))
      return
    }

    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > MAX_BYTES) {
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      let raw = null
      try {
        raw = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {
        send(res, 400, JSON.stringify({ error: "invalid json" }))
        return
      }
      if (raw?.gone) {
        forget(text(raw.client, 64) ?? "")
        send(res, 204, "")
        return
      }
      if (!accept(raw)) {
        send(res, 400, JSON.stringify({ error: "unusable report" }))
        return
      }
      send(res, 204, "")
    })
    req.on("error", () => {
      /* the sender went away; nothing to answer */
    })
  }

  return {
    port,

    /** Bind the endpoint. Resolves to the port, or null when it is unavailable. */
    start() {
      return new Promise((resolve) => {
        if (server) {
          resolve(port)
          return
        }
        const instance = http.createServer(handle)
        instance.on("error", (error) => {
          if (error?.code === "EADDRINUSE") {
            console.warn(
              `[status] port ${port} is in use, so the web chat app cannot report to this window`,
            )
          } else {
            console.warn("[status] endpoint unavailable:", error?.message ?? error)
          }
          server = null
          resolve(null)
        })
        instance.listen(port, host, () => {
          server = instance
          sweepTimer = setInterval(sweep, SWEEP_MS)
          // A sweep must not keep the process alive on its own.
          sweepTimer.unref?.()
          console.log(`[status] listening on http://${host}:${port}/status`)
          resolve(port)
        })
      })
    },

    stop() {
      if (sweepTimer) clearInterval(sweepTimer)
      sweepTimer = null
      server?.close()
      server = null
      clients.clear()
      publishedModels = null
      handoffListeners.clear()
      focusListeners.clear()
    },

    /** The live picture, for the renderer's first paint and for a manual look. */
    snapshot,

    /**
     * Publish the starred models, for a local caller that offers them itself —
     * the launcher's `model:` tag.
     *
     * The list belongs to the window (the picker's starred models are in its
     * `localStorage`), so it is pushed whole whenever it changes rather than
     * asked for over the endpoint: a push also covers the moment the catalogue
     * arrives, which is when the starred keys finally have names. Anything that
     * is not shaped like a report leaves the previous list standing.
     */
    publishModels(next) {
      if (!next || typeof next !== "object") return false
      publishedModels = normalizeModels(next)
      return true
    },

    /** The published model list, for a test or a manual look. */
    models: () => publishedModels ?? normalizeModels(null),

    /** Subscribe to changes; returns an unsubscribe function. Fires immediately. */
    onChange(listener) {
      listeners.add(listener)
      listener(snapshot())
      return () => listeners.delete(listener)
    },

    /**
     * Subscribe to handoff requests from `/handoff`; returns an unsubscribe
     * function. The reply to the caller is not theirs to give — the request has
     * been accepted once a listener has seen it.
     */
    onHandoff(listener) {
      handoffListeners.add(listener)
      return () => handoffListeners.delete(listener)
    },

    /**
     * Subscribe to conversation requests from `/focus`; returns an unsubscribe
     * function. The listener owns the window, so it is what actually raises it
     * and opens the conversation.
     */
    onFocus(listener) {
      focusListeners.add(listener)
      return () => focusListeners.delete(listener)
    },
  }
}

module.exports = { createStatusServer, PREFERRED_PORT, EXPIRY_MS, isSessionID }
