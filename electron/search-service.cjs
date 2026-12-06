/**
 * Conversation content search: an FTS5/BM25 index over opencode's own database.
 *
 * This is the `opencode-search` service absorbed into the Studio. It used to be
 * a pm2-managed Bun process shared with other clients; now it lives in this
 * process, with `node:sqlite` standing in for `bun:sqlite`, so the index and its
 * loopback listener are exactly as long-lived as the app. The Bun service's
 * database files and sync model are unchanged, which is what lets an existing
 * index be carried over as-is.
 *
 * Each configured source database is opened READ-ONLY (WAL allows many
 * concurrent readers) and indexed into a private FTS5 database. One listener
 * serves every source, and each result carries the source it came from.
 *
 * opencode v2 stores conversations in `session_v2` and `session_message` (the
 * `session`/`message`/`part` tables are the legacy v1 shape and are ignored).
 * A message's `data` JSON is the unit of indexing: user text for user messages,
 * and the text and tool errors inside `content[]` for assistant messages.
 *
 * Sync strategy (per source):
 *   - initial backfill of all searchable messages, in pages so the main process
 *     keeps answering while it runs
 *   - `max(session_message.time_updated)` as a cheap cross-process change
 *     detector; when it advances, index messages newer than the stored watermark
 *   - a periodic reconcile against `session_v2` drops rows whose conversation
 *     no longer exists, so a deletion is reflected in search rather than
 *     lingering in the index forever
 *
 * Endpoints (also served under `/search-api`, the path the renderer uses):
 *   GET /health
 *   GET /search?q=<query>&source=<name>&limit=<n>&directory=<path>
 *   GET /sessions?source=<name>&limit=<n>&offset=<n>&directory=<path>
 *   GET /debug
 *
 * Environment overrides:
 *   SEARCH_DB        own FTS index file       (set by main: userData/search.db)
 *   SEARCH_SOURCES   name=path, comma separated (default: opencode=~/.local/share/opencode/opencode.db)
 *   SEARCH_PORT      loopback port            (default 27184)
 *   SEARCH_HOST      bind address             (default 127.0.0.1)
 *   SEARCH_ORIGINS   extra CORS origins       (none; loopback is always allowed)
 *   SEARCH_POLL_MS   sync poll interval       (default 1000)
 *   SEARCH_PRUNE_MS  deleted-session sweep interval (default 60000)
 */
const { DatabaseSync } = require("node:sqlite")
const { createServer } = require("node:http")
const { homedir } = require("node:os")
const { dirname, join } = require("node:path")
const { mkdirSync } = require("node:fs")

const PORT = Number(process.env.SEARCH_PORT || 27184)
const HOST = process.env.SEARCH_HOST || "127.0.0.1"
/** Mount point on the app's own origin; the router answers these paths bare too. */
const PREFIX = "/search-api"
// Extra allowed origins. Loopback origins are always allowed (see
// `allowedOrigin`), so this defaults to none rather than `*` — a wildcard would
// let any website read the user's conversations.
const ORIGINS = (process.env.SEARCH_ORIGINS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean)
const POLL_MS = Number(process.env.SEARCH_POLL_MS || 1000)
const PRUNE_MS = Number(process.env.SEARCH_PRUNE_MS || 60_000)

/** Bump when the index schema changes; the index is rebuilt on mismatch. */
const SCHEMA_VERSION = 4

/** Messages indexed per sync step; a long backfill yields between steps. */
const PAGE = 2000

/**
 * The text to index for one `session_message` row. User messages carry `text`;
 * assistant messages carry `content[]` parts, of which the text parts and any
 * tool error messages are searchable. Reasoning is deliberately excluded.
 */
const TEXT_SQL = `CASE m.type
    WHEN 'user' THEN coalesce(json_extract(m.data, '$.text'), '')
    WHEN 'assistant' THEN trim(
      coalesce((SELECT group_concat(json_extract(j.value, '$.text'), ' ')
                FROM json_each(m.data, '$.content') j
                WHERE json_extract(j.value, '$.type') = 'text'), '') || ' ' ||
      coalesce((SELECT group_concat(
                  coalesce(json_extract(j.value, '$.state.error.message'), json_extract(j.value, '$.state.error')), ' ')
                FROM json_each(m.data, '$.content') j
                WHERE json_extract(j.value, '$.type') = 'tool'
                  AND json_extract(j.value, '$.state.status') = 'error'), '')
    )
    ELSE ''
  END`

/** `name=path` pairs; `options.sources` wins, then the environment. */
function parseSources(options = {}) {
  if (Array.isArray(options.sources)) {
    return options.sources.filter((source) => source?.name && source?.path).map(({ name, path }) => ({ name, path }))
  }
  const raw = process.env.SEARCH_SOURCES ?? `opencode=${join(homedir(), ".local", "share", "opencode", "opencode.db")}`
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const eq = entry.indexOf("=")
      const name = (eq === -1 ? entry : entry.slice(0, eq)).trim()
      const path = expandHome((eq === -1 ? "" : entry.slice(eq + 1)).trim())
      return { name, path }
    })
    .filter((source) => source.name && source.path)
}

const expandHome = (value) => (value.startsWith("~") ? join(homedir(), value.slice(1)) : value)

/* -------------------------------------------------------------------------- */
/* Index                                                                       */
/* -------------------------------------------------------------------------- */

/** The private FTS database, its statements and the configured sources. */
let index = null
let statements = null
let sources = []
let sourceByName = new Map()
let sessionCaches = new Map()

/**
 * Open (creating when needed) the private index and bring its schema up to
 * date. The index is derived data: on a schema change it is dropped and
 * rebuilt by the normal backfill.
 */
function openIndex(file) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA synchronous = NORMAL")

  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);")
  const storedSchema = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value ?? 0)
  if (storedSchema !== SCHEMA_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS message_fts;
      DROP TABLE IF EXISTS messages;
      DROP TABLE IF EXISTS source_state;
      DROP TABLE IF EXISTS live_sessions;
    `)
    db.prepare(
      "INSERT INTO meta(key, value) VALUES('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(SCHEMA_VERSION))
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      updated INTEGER,
      text TEXT,
      UNIQUE(source, message_id)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
      text, content='messages', content_rowid='id',
      tokenize='porter unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO message_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO message_fts(message_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO message_fts(message_fts, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO message_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TABLE IF NOT EXISTS source_state (
      name TEXT PRIMARY KEY,
      db_path TEXT,
      watermark INTEGER
    );
    -- The conversations the last reconcile saw in the source, so a deleted one
    -- can be subtracted rather than searched for.
    CREATE TABLE IF NOT EXISTS live_sessions (id TEXT PRIMARY KEY);
  `)

  return db
}

/**
 * A source database is opened fresh per use: a long-lived read-only WAL
 * connection can pin to an old snapshot, hiding newly committed rows.
 */
function withSource(source, fn) {
  const db = new DatabaseSync(source.path, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

const getWatermark = (source) => statements.watermark.get(source)?.watermark ?? 0

const setWatermark = (source, dbPath, value) => statements.setWatermark.run(source, dbPath, value)

/** Newest message timestamp in a source db — the sync change signal. */
function newestMessageUpdated(db) {
  return db.prepare("SELECT max(time_updated) AS v FROM session_message").get()?.v ?? 0
}

/* -------------------------------------------------------------------------- */
/* Sync                                                                        */
/* -------------------------------------------------------------------------- */

let pollTimer = null
let polls = 0
let lastError = null
let lastSync = {}
let lastPrune = {}
/** Sources with work queued, and whether a pump is already scheduled. */
const pending = new Set()
let pumping = false
let listening = false
let server = null

/**
 * Index at most one page of one queued source, then yield to the event loop.
 *
 * A fresh index (or a schema rebuild) can be tens of thousands of messages;
 * indexing it in one blocking pass would freeze the main process — and the
 * window that talks to it — until it finished. Returning to the loop between
 * pages keeps the app usable while the backfill catches up.
 *
 * Returns true when the source has more pages to index.
 */
function syncStep(source) {
  return withSource(source, (db) => {
    const newest = newestMessageUpdated(db)
    const watermark = getWatermark(source.name)
    if (newest <= watermark) return false

    const rows = db
      .prepare(
        `SELECT m.id AS message_id, m.session_id AS session_id, m.time_updated AS updated,
                ${TEXT_SQL} AS text
         FROM session_message m
         WHERE m.type IN ('user', 'assistant') AND m.time_updated > ? AND length(${TEXT_SQL}) > 0
         ORDER BY m.time_updated, m.id
         LIMIT ${PAGE}`,
      )
      .all(watermark)

    if (rows.length === 0) {
      // Only non-indexable messages (system, idle, switches) remain. Advance
      // past them too, so the scan window never grows.
      setWatermark(source.name, source.path, newest)
      lastSync[source.name] = { watermark, newest, indexed: 0, next: newest }
      return false
    }

    index.exec("BEGIN IMMEDIATE")
    try {
      for (const row of rows) {
        statements.upsert.run(source.name, row.message_id, row.session_id, row.updated, row.text)
      }
      index.exec("COMMIT")
    } catch (error) {
      try {
        index.exec("ROLLBACK")
      } catch {
        /* the transaction is already gone */
      }
      throw error
    }

    const next = rows[rows.length - 1].updated
    // A short page is the last one: rows written during the pass are > newest
    // and caught by the next poll.
    const more = rows.length === PAGE
    setWatermark(source.name, source.path, more ? next : Math.max(next, newest))
    lastSync[source.name] = { watermark, newest, indexed: rows.length, next }
    console.log(`[search] ${source.name}: indexed ${rows.length} messages (watermark ${next})`)
    return more
  })
}

/** Queue a sync pass for every source; the pump does the work a page at a time. */
function queueSync() {
  if (!listening) return
  for (const source of sources) pending.add(source.name)
  if (pumping) return
  pumping = true
  setImmediate(pump)
}

function pump() {
  const name = pending.values().next().value
  if (!listening || name === undefined) {
    pending.clear()
    pumping = false
    return
  }
  const source = sourceByName.get(name)
  let more = false
  try {
    more = syncStep(source)
  } catch (error) {
    lastError = String(error)
    console.error(`[search] sync failed for ${name}:`, error)
  }
  if (!more) pending.delete(name)
  setImmediate(pump)
}

/* -------------------------------------------------------------------------- */
/* Deletions                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Conversations the index has seen, per source, from the previous reconcile.
 * Keeping the set in memory turns the common case — nothing was deleted — into
 * a comparison with no writes at all.
 */
const liveCache = new Map()

/**
 * Drop indexed messages whose conversation is no longer in the source.
 *
 * A deletion does not move `max(time_updated)`, so the watermark never notices
 * one; this reconcile is what keeps the index honest. The first pass of a
 * process also cleans up rows left by conversations deleted while the app was
 * closed, which is why it does a full sweep rather than only the difference.
 */
function pruneSource(source) {
  let ids
  try {
    ids = withSource(source, (db) => db.prepare("SELECT id FROM session_v2").all().map((row) => row.id))
  } catch (error) {
    console.warn(`[search] prune skipped for ${source.name}:`, error?.message ?? error)
    return 0
  }

  const live = new Set(ids)
  const previous = liveCache.get(source.name)
  liveCache.set(source.name, live)

  // A first pass sweeps everything the index holds; later passes only touch
  // conversations that disappeared since the previous look.
  const gone = previous ? [...previous].filter((id) => !live.has(id)) : null
  if (gone && gone.length === 0) return 0

  let removed = 0
  index.exec("BEGIN IMMEDIATE")
  try {
    if (gone) {
      for (let i = 0; i < gone.length; i += 400) {
        const chunk = gone.slice(i, i + 400)
        const marks = chunk.map(() => "?").join(", ")
        removed += index
          .prepare(`DELETE FROM messages WHERE source = ? AND session_id IN (${marks})`)
          .run(source.name, ...chunk).changes
      }
    } else {
      statements.clearLive.run()
      for (const id of live) statements.insertLive.run(id)
      removed = statements.deleteOrphans.run(source.name).changes
    }
    index.exec("COMMIT")
  } catch (error) {
    try {
      index.exec("ROLLBACK")
    } catch {
      /* the transaction is already gone */
    }
    throw error
  }

  lastPrune[source.name] = { live: live.size, removed, at: Date.now() }
  if (removed) console.log(`[search] ${source.name}: dropped ${removed} messages of deleted conversations`)
  return removed
}

function pruneAll() {
  for (const source of sources) {
    try {
      pruneSource(source)
    } catch (error) {
      lastError = String(error)
      console.error(`[search] prune failed for ${source.name}:`, error)
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Session metadata cache (per source)                                         */
/* -------------------------------------------------------------------------- */

/**
 * Root conversations (no subagents) of a source, keyed by session id. Archived
 * conversations are excluded: they stay in the database but leave the lists.
 */
function sessions(source) {
  const cached = sessionCaches.get(source.name)
  if (cached && Date.now() - cached.at < 1000) return cached.map
  const rows = withSource(source, (db) =>
    db
      .prepare(
        "SELECT id, title, directory, time_updated FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL",
      )
      .all(),
  )
  const map = new Map(
    rows.map((row) => [row.id, { title: row.title ?? "", directory: row.directory, updated: row.time_updated }]),
  )
  sessionCaches.set(source.name, { at: Date.now(), map })
  return map
}

/**
 * Resolve the `source` query parameter: default to the only source, if there
 * is one. A stale name is tolerated in single-source setups.
 */
function resolveSource(name) {
  if (name) {
    const found = sourceByName.get(name)
    if (found) return found
    return sources.length === 1 ? sources[0] : null
  }
  return sources.length === 1 ? sources[0] : null
}

/* -------------------------------------------------------------------------- */
/* Query                                                                       */
/* -------------------------------------------------------------------------- */

/** Build a safe FTS5 MATCH expression: quoted terms joined by `op`. */
function matchExpr(query, op) {
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .slice(0, 16)
  if (terms.length === 0) return null
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(` ${op} `)
}

function search(query, source, limit, directory) {
  const trimmed = query.trim()
  if (!trimmed) return []

  // A directory scope can push a project's matches past a small candidate
  // window, so widen it when filtering.
  const candidates = directory ? 5000 : 2000

  // Prefer sessions matching every term; fall back to any term.
  let hits = statements.search.all(matchExpr(trimmed, "AND") ?? "", source.name, candidates)
  if (hits.length === 0) hits = statements.search.all(matchExpr(trimmed, "OR") ?? "", source.name, candidates)

  const meta = sessions(source)
  const best = new Map()
  for (const hit of hits) {
    const info = meta.get(hit.session_id)
    if (!info) continue // deleted session or subagent
    if (directory && info.directory !== directory) continue
    const current = best.get(hit.session_id)
    if (!current || hit.score < current.score)
      best.set(hit.session_id, { score: hit.score, snippet: hit.snippet, messageID: hit.message_id })
  }

  return [...best.entries()]
    .sort((a, b) => a[1].score - b[1].score)
    .slice(0, limit)
    .map(([sessionID, hit]) => {
      const info = meta.get(sessionID)
      return {
        source: source.name,
        sessionID,
        title: info.title,
        directory: info.directory,
        updated: info.updated,
        score: hit.score,
        snippet: hit.snippet,
      }
    })
}

/* -------------------------------------------------------------------------- */
/* HTTP                                                                        */
/* -------------------------------------------------------------------------- */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"])

/**
 * Allow an origin if it is explicitly listed, if `*` is configured, or if it
 * is a loopback origin (`127.0.0.1:*`, `localhost:*`, `*.localhost:*`). The
 * loopback rule keeps dev servers on arbitrary ports working without config.
 */
function allowedOrigin(origin) {
  if (ORIGINS.includes("*")) return origin ?? "*"
  if (!origin) return null
  if (ORIGINS.includes(origin)) return origin
  try {
    const host = new URL(origin).hostname.toLowerCase()
    if (LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost")) return origin
  } catch {
    /* not a URL */
  }
  return null
}

function corsHeaders(request) {
  const origin = allowedOrigin(request.headers.origin ?? null)
  if (!origin) return {}
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  }
}

function sendJSON(request, response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(request) })
  response.end(JSON.stringify(body))
}

function handle(request, response) {
  if (request.method === "OPTIONS") {
    response.writeHead(204, corsHeaders(request))
    response.end()
    return
  }

  const url = new URL(request.url || "/", `http://${HOST}`)
  // The renderer reaches the service through the app's own origin, where the
  // Vite/static server keeps this prefix. Accept it here too, so both the
  // proxied and the direct address work.
  let pathname = url.pathname
  if (pathname === PREFIX) pathname = "/"
  else if (pathname.startsWith(`${PREFIX}/`)) pathname = pathname.slice(PREFIX.length)

  if (pathname === "/health") {
    return sendJSON(request, response, 200, {
      ok: true,
      sources: sources.map((source) => ({
        name: source.name,
        db: source.path,
        parts: statements.parts.get(source.name)?.n ?? 0,
        sessions: sessions(source).size,
        watermark: getWatermark(source.name),
      })),
    })
  }

  if (pathname === "/sessions") {
    const source = resolveSource(url.searchParams.get("source"))
    if (!source) return sendJSON(request, response, 400, { error: "unknown or ambiguous source" })
    const directory = url.searchParams.get("directory") || undefined
    const limit = Math.min(50000, Math.max(1, Number(url.searchParams.get("limit") ?? 2000) || 2000))
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0)
    const all = [...sessions(source).entries()]
      .filter(([, meta]) => !directory || meta.directory === directory)
      .sort((a, b) => b[1].updated - a[1].updated)
    return sendJSON(request, response, 200, {
      source: source.name,
      total: all.length,
      results: all.slice(offset, offset + limit).map(([sessionID, meta]) => ({
        source: source.name,
        sessionID,
        title: meta.title,
        directory: meta.directory,
        updated: meta.updated,
      })),
    })
  }

  if (pathname === "/debug") {
    return sendJSON(request, response, 200, {
      polls,
      lastError,
      lastSync,
      lastPrune,
      sources: sources.map((source) => ({
        name: source.name,
        db: source.path,
        watermark: getWatermark(source.name),
        newest: withSource(source, (db) => newestMessageUpdated(db)),
      })),
    })
  }

  if (pathname === "/search") {
    const source = resolveSource(url.searchParams.get("source"))
    if (!source) return sendJSON(request, response, 400, { error: "unknown or ambiguous source" })
    const q = url.searchParams.get("q") ?? ""
    const directory = url.searchParams.get("directory") || undefined
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20))
    return sendJSON(request, response, 200, { results: search(q, source, limit, directory) })
  }

  return sendJSON(request, response, 404, { error: "not found" })
}

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Open the index and bind the loopback listener.
 *
 * `options.dbFile` is where the app wants its index kept (main passes
 * `userData/search.db`); `options.sources` may name the databases to index.
 * Resolves once the listener is accepting, rejects (e.g. `EADDRINUSE`) so the
 * caller can say why search is unavailable.
 */
async function start(options = {}) {
  if (listening) return PORT

  const dbFile = options.dbFile || process.env.SEARCH_DB || join(homedir(), ".config", "opencode-projects-studio", "search.db")
  sources = parseSources(options)
  sourceByName = new Map(sources.map((source) => [source.name, source]))
  sessionCaches = new Map()
  liveCache.clear()

  index = openIndex(dbFile)
  statements = {
    watermark: index.prepare("SELECT watermark FROM source_state WHERE name = ?"),
    setWatermark: index.prepare(
      `INSERT INTO source_state(name, db_path, watermark) VALUES(?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET db_path = excluded.db_path, watermark = excluded.watermark`,
    ),
    upsert: index.prepare(
      `INSERT INTO messages(source, message_id, session_id, updated, text) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source, message_id) DO UPDATE SET
         session_id = excluded.session_id, updated = excluded.updated, text = excluded.text`,
    ),
    parts: index.prepare("SELECT count(*) AS n FROM messages WHERE source = ?"),
    insertLive: index.prepare("INSERT OR IGNORE INTO live_sessions(id) VALUES (?)"),
    clearLive: index.prepare("DELETE FROM live_sessions"),
    deleteOrphans: index.prepare(
      "DELETE FROM messages WHERE source = ? AND session_id NOT IN (SELECT id FROM live_sessions)",
    ),
    search: index.prepare(
      `SELECT m.source AS source, m.session_id AS session_id, m.message_id AS message_id,
              bm25(message_fts) AS score,
              snippet(message_fts, 0, '', '', ' … ', 14) AS snippet
       FROM message_fts JOIN messages m ON m.id = message_fts.rowid
       WHERE message_fts MATCH ? AND m.source = ?
       ORDER BY score
       LIMIT ?`,
    ),
  }

  server = createServer((request, response) => {
    try {
      handle(request, response)
    } catch (error) {
      lastError = String(error)
      console.error("[search] request failed:", error)
      if (!response.headersSent) sendJSON(request, response, 500, { error: "internal error" })
      else response.end()
    }
  })

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off("listening", onListening)
        reject(error)
      }
      const onListening = () => {
        server.off("error", onError)
        listening = true
        // A carried-over index may hold conversations deleted while the app was
        // closed; the first reconcile is a full sweep and clears them.
        pruneAll()
        pollTimer = setInterval(() => {
          polls++
          queueSync()
          if (PRUNE_MS > 0 && polls % Math.max(1, Math.round(PRUNE_MS / POLL_MS)) === 0) pruneAll()
        }, POLL_MS)
        // First pass right away, so an index carried over from an earlier run is
        // brought up to date without waiting a poll interval.
        queueSync()
        console.log(
          `[search] listening on http://${HOST}:${server.address().port} ` +
            `(sources: ${sources.map((source) => `${source.name}=${source.path}`).join(", ")})`,
        )
        console.log(`[search] index: ${dbFile}`)
        resolve(server.address().port)
      }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen(PORT, HOST)
    })
  } catch (error) {
    // A port conflict (an older service still holding 27184, say) must not
    // leave the index open with nobody able to query it.
    await stop()
    throw error
  }

  return server.address().port
}

/** Close the listener and the index; safe to call when it never started. */
async function stop() {
  listening = false
  pending.clear()
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()))
    server = null
  }
  if (index) {
    try {
      index.close()
    } catch {
      /* already closed */
    }
    index = null
    statements = null
  }
}

module.exports = { start, stop, PORT, PREFIX }
