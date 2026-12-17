/**
 * Conversation content search: a hybrid index over opencode's own database.
 *
 * Two retrievers read the same message text:
 *
 *   - FTS5 with `bm25()` — exact words, stems, identifiers, error strings. This
 *     is what a code-heavy conversation corpus is actually made of, so it stays
 *     the backbone.
 *   - sqlite-vec over local embeddings — meaning rather than wording, so a
 *     question asked with different words than the answer used still finds the
 *     thread. The model runs in a worker thread on this machine; nothing is
 *     sent anywhere.
 *
 * `mode=hybrid` runs both and fuses the two session rankings with reciprocal
 * rank fusion, which needs no calibration between a negative BM25 score and a
 * cosine distance. `mode=keyword` and `mode=vector` ask for one retriever
 * alone. In a hybrid answer the semantic half can extend a lexical one but not
 * claim a match on its own: when none of the query's words occur in scope its
 * nearest neighbours are the corpus's background — an identifier no
 * conversation mentions sits no closer than gibberish — so they come back as a
 * short, explicitly approximate list instead of results.
 *
 * Each configured source database is opened READ-ONLY (WAL allows many
 * concurrent readers) and indexed into a private database. One listener serves
 * every source, and each result carries the source it came from.
 *
 * opencode v2 stores conversations in `session_v2` and `session_message` (the
 * `session`/`message`/`part` tables are the legacy v1 shape and are ignored).
 * A message's `data` JSON is the unit of indexing: user text for user messages,
 * and the text, short tool inputs and tool errors inside `content[]` for
 * assistant messages.
 *
 * Newer opencode builds stream an assistant reply into `session_part` instead
 * of filling `content[]`: the message row keeps only its metadata and the
 * reply's text, reasoning and tool calls live one row per part. A message whose
 * `content[]` is empty is therefore completed from its parts, and only the text
 * parts, the short tool inputs and tool errors are searchable, exactly as with
 * the inline shape — the reasoning is excluded either way.
 *
 * A tool call's arguments are searchable too when they are short enough to
 * describe the action (a search query, a URL, a path, a command) rather than
 * carry its data (see `TOOL_INPUT_CHARS`).
 *
 * Sync strategy (per source):
 *   - a first pass in source rowid order, a page at a time. `session_message`
 *     has no index on `time_updated`, so ordering by it would scan and sort the
 *     whole table — and extract the JSON of every message — on every page; the
 *     primary-key cursor touches each row exactly once and costs nothing
 *   - afterwards `max(session_message.time_updated)` is the cheap change
 *     detector; when it advances, the messages newer than the stored watermark
 *     are indexed
 *   - a periodic reconcile against `session_v2` drops rows whose conversation
 *     no longer exists, so a deletion is reflected in search rather than
 *     lingering in the index forever
 *
 * Endpoints (also served under `/search-api`, the path the renderer uses):
 *   GET /health
 *   GET /search?q=<query>&source=<name>&limit=<n>&directory=<path>&mode=<hybrid|keyword|vector>
 *   GET /sessions?source=<name>&limit=<n>&offset=<n>&directory=<path>
 *   GET /debug
 *
 * Both listing endpoints take an optional `includePrivate=<directory>`: the one
 * private project whose conversations the caller may see. The app passes its
 * open project there, so a private project's history is found from the project
 * but not from anywhere else. Other private projects stay out, and a request
 * scoped to a private `directory` is allowed by definition.
 *
 * Environment overrides:
 *   SEARCH_DB          own index file       (set by main: userData/search.db)
 *   SEARCH_CONFIG      runtime config carrying `privateProjects` (set by main)
 *   SEARCH_SOURCES     name=path, comma separated (default: opencode=~/.local/share/opencode/opencode.db)
 *   SEARCH_PORT        loopback port        (default 27184)
 *   SEARCH_HOST        bind address         (default 127.0.0.1)
 *   SEARCH_ORIGINS     extra CORS origins   (none; loopback is always allowed)
 *   SEARCH_POLL_MS     sync poll interval   (default 1000)
 *   SEARCH_PRUNE_MS    deleted-session sweep interval (default 60000)
 *   SEARCH_MODE        default retrieval mode (default hybrid)
 *   SEARCH_EMBED       `0` turns vectors off (keyword search only)
 *   SEARCH_EMBED_MODEL embedding model id or local directory
 *   SEARCH_EMBED_CACHE where the model is cached
 *   SEARCH_EMBED_THREADS  inference threads (default 4)
 */
const { DatabaseSync } = require("node:sqlite")
const { createServer } = require("node:http")
const { homedir } = require("node:os")
const { dirname, join } = require("node:path")
const { mkdirSync, statSync } = require("node:fs")
const runtimeConfig = require("./runtime-config.cjs")
const embeddings = require("./search-embeddings.cjs")

/** sqlite-vec ships a prebuilt extension; without it search stays lexical. */
let vectorExtension = null
try {
  vectorExtension = require("sqlite-vec")
} catch (error) {
  console.warn("[search] sqlite-vec unavailable, vectors disabled:", error?.message ?? error)
}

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
const DEFAULT_MODE = ["keyword", "vector", "hybrid"].includes(process.env.SEARCH_MODE ?? "")
  ? process.env.SEARCH_MODE
  : "hybrid"
/**
 * The runtime config that carries `privateProjects`.
 *
 * The file is read on every request (stat-checked first) rather than at start,
 * so marking a project private takes effect on the next keystroke — no restart
 * and no cache to invalidate.
 */
const CONFIG_FILE = process.env.SEARCH_CONFIG || ""
let privateCache = { mtime: -1, patterns: [] }

/** The `privateProjects` patterns, keeping the last read while the file is unchanged. */
function privatePatterns() {
  if (!CONFIG_FILE) return privateCache.patterns
  try {
    const { mtimeMs } = statSync(CONFIG_FILE)
    if (mtimeMs === privateCache.mtime) return privateCache.patterns
    privateCache = { mtime: mtimeMs, patterns: runtimeConfig.privateProjects(CONFIG_FILE) }
  } catch {
    // A missing config means no private projects, which is the safe default:
    // nothing is hidden that the file did not name.
    privateCache = { mtime: -1, patterns: [] }
  }
  return privateCache.patterns
}

/**
 * The one private project a request may see, if any.
 *
 * A scoped search is allowed by definition — its `directory` is the whole
 * corpus of the answer — while an unscoped one may name its open project in
 * `includePrivate`. The named directory still has to be private, so a caller
 * cannot open somebody else's project by naming it, and a public scope needs no
 * allowance at all.
 */
function allowanceFor(directory, includePrivate) {
  const requested = directory || includePrivate
  if (!requested) return null
  const allowance = runtimeConfig.normalizeDirectory(requested)
  return runtimeConfig.matchesProject(allowance, privatePatterns()) ? allowance : null
}

/** Whether a conversation in `directory` may appear in this answer. */
function visibleDirectory(directory, allow) {
  const target = runtimeConfig.normalizeDirectory(directory)
  if (!runtimeConfig.matchesProject(target, privatePatterns())) return true
  return allow !== null && target === allow
}

/** Bump when the index schema changes; the index is rebuilt on mismatch. */
const SCHEMA_VERSION = 5

/** Messages indexed per sync step; a long backfill yields between steps. */
const PAGE = 2000
/** Messages embedded per step. Small, so a query never waits long behind one. */
const EMBED_BATCH = 16
/** Breathing room between embedding steps: this is a background chore. */
const EMBED_PAUSE_MS = 10
/**
 * Messages considered per query before folding to conversations. The scan cost
 * grows with this, and a few hundred nearest messages already name every
 * conversation worth showing.
 */
const VECTOR_K = 250
/** Reciprocal rank fusion constant; 60 is the value from the original paper. */
const RRF_K = 60
/**
 * How much closer than the nearest hit a conversation has to be to join a
 * hybrid answer. A 384-dimensional model compresses everything into a narrow
 * band of distances, so an absolute cut would be meaningless; this relative
 * one drops the tail that only shares a topic with the query.
 */
const VECTOR_WINDOW = 0.06
/** How many conversations a hybrid answer offers when only meaning matched. */
const APPROXIMATE_LIMIT = 5
/** Dimension assumed before the model has reported its own. */
const DEFAULT_DIMS = 384
/** Re-embedding backoff after a failure, capped. */
const EMBED_RETRY_MS = 15_000
/**
 * How long a query waits for the embedding worker before the answer degrades
 * to BM25 alone. The worker may still be finishing a backfill batch, and a
 * lexical answer now beats a client that thinks the whole service is offline.
 */
const QUERY_EMBED_TIMEOUT_MS = 2500

/**
 * A message's tool calls contribute their arguments when they read as a
 * description of the action — a search query, a URL, a path, a command — and
 * not when they carry the data itself: a `write` input holds a whole file, an
 * `edit` its old and new bodies, and indexing those would turn the index into
 * a copy of the working tree and every search result into a code hit. The
 * length cutoff tells the two apart, and it is what lets a conversation be
 * found by what it went looking for even when its reply only names the subject
 * once inside a long comparison table.
 */
const TOOL_INPUT_CHARS = 300

/** The searchable text of one part: a text part's words, a short tool input, or a tool error. */
function partText(part) {
  if (part?.type === "text" && typeof part.text === "string") return part.text
  if (part?.type !== "tool") return ""
  const state = part.state
  if (state?.status === "error") {
    const error = state.error
    const message = error && typeof error === "object" ? error.message : error
    if (typeof message === "string") return message
  }
  const input = state?.input
  if (!input || typeof input !== "object") return ""
  const text = Object.values(input)
    .filter((value) => typeof value === "string")
    .join(" ")
    .trim()
  return text.length > 0 && text.length <= TOOL_INPUT_CHARS ? text : ""
}

/** Whether a source keeps assistant replies in `session_part` (see above). */
const partTableCache = new Map()
function hasSessionParts(source, db) {
  const cached = partTableCache.get(source.name)
  if (cached !== undefined) return cached
  const found = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_part'").get(),
  )
  partTableCache.set(source.name, found)
  return found
}

/**
 * The `{type, data}` part rows of the given messages, by message id. Only the
 * kinds that carry searchable text are fetched, so a page does not drag every
 * tool result through the JSON parser.
 */
function partsByMessage(db, messageIDs) {
  const byMessage = new Map()
  for (let i = 0; i < messageIDs.length; i += 400) {
    const chunk = messageIDs.slice(i, i + 400)
    const marks = chunk.map(() => "?").join(", ")
    const rows = db
      .prepare(
        `SELECT message_id, data FROM session_part
         WHERE message_id IN (${marks}) AND type IN ('text', 'tool')`,
      )
      .all(...chunk)
    for (const row of rows) {
      const list = byMessage.get(row.message_id) ?? []
      list.push(row.data)
      byMessage.set(row.message_id, list)
    }
  }
  return byMessage
}

/**
 * The `session_part` rows of a page's assistant messages, keyed by message id.
 * Sources that predate the parts table simply have none.
 */
function repliesOf(db, source, rows) {
  if (!hasSessionParts(source, db)) return new Map()
  const ids = rows.filter((row) => row.type === "assistant").map((row) => row.message_id)
  return ids.length > 0 ? partsByMessage(db, ids) : new Map()
}

/**
 * The text to index for one `session_message` row. User messages carry `text`;
 * assistant messages carry `content[]` parts, of which the text parts, the
 * short tool inputs and any tool error messages are searchable. Reasoning is
 * deliberately excluded.
 *
 * `replies` holds the `session_part` rows of a newer reply whose `content[]` is
 * empty; the inline parts win when both exist, so a message is never indexed
 * twice over.
 *
 * This runs in JavaScript rather than as a SQL expression over `json_each`: the
 * same expression in a paged `SELECT` list silently returned an empty string
 * for assistant replies whose `content[]` opens with a reasoning part — some
 * six thousand messages that then never entered the index.
 */
function messageText(type, json, replies = []) {
  if (type !== "user" && type !== "assistant") return ""
  let data
  try {
    data = typeof json === "string" && json.length > 0 ? JSON.parse(json) : null
  } catch {
    data = null
  }
  if (type === "user") return typeof data?.text === "string" ? data.text : ""

  const parts = []
  for (const part of Array.isArray(data?.content) ? data.content : []) {
    const text = partText(part)
    if (text) parts.push(text)
  }
  if (parts.length === 0) {
    for (const raw of replies) {
      let part
      try {
        part = JSON.parse(raw)
      } catch {
        continue
      }
      const text = partText(part)
      if (text) parts.push(text)
    }
  }
  return parts.join(" ").trim()
}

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

/** The private index database, its statements and the configured sources. */
let index = null
let statements = null
let sources = []
let sourceByName = new Map()
let sessionCaches = new Map()
/** Dimension of the `message_vec` table as it currently exists. */
let vectorDims = 0

/**
 * Open (creating when needed) the private index and bring its schema up to
 * date. The index is derived data: on a schema change it is dropped and
 * rebuilt by the normal backfill.
 */
function openIndex(file, options = {}) {
  mkdirSync(dirname(file), { recursive: true })

  // Extension loading is refused unless the connection was opened for it.
  let db
  try {
    db = new DatabaseSync(file, { allowExtension: true })
  } catch {
    db = new DatabaseSync(file)
  }
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA synchronous = NORMAL")

  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);")
  const readMeta = (key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value
  const writeMeta = (key, value) =>
    db
      .prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, String(value))

  // The module has to be loaded before the schema reset below: only the module
  // that owns a virtual table can drop it, so `DROP TABLE message_vec` on a
  // connection without sqlite-vec fails with "no such module: vec0" — which
  // used to take the whole service down, not just the vectors.
  let vectors = false
  if (vectorExtension) {
    try {
      db.loadExtension(vectorExtension.getLoadablePath())
      vectors = true
    } catch (error) {
      console.warn("[search] sqlite-vec failed to load, vectors disabled:", error?.message ?? error)
    }
  }

  const storedSchema = Number(readMeta("schema") ?? 0)
  /** A `message_vec` that could not be dropped at all, because its module was missing. */
  let staleVectors = readMeta("stale_vec") === "1"
  if (storedSchema !== SCHEMA_VERSION) {
    // Each drop stands alone: one table that cannot go must not cost the reset
    // the rest of the index. A leftover `message_vec` is inert while nothing
    // names it, but its rows no longer line up with `messages`, so it is marked
    // for a rebuild rather than trusted.
    for (const table of ["message_vec", "message_fts", "messages", "source_state", "live_sessions"]) {
      try {
        db.exec(`DROP TABLE IF EXISTS ${table}`)
      } catch (error) {
        console.warn(`[search] could not drop ${table}: ${error?.message ?? error}`)
        if (table === "message_vec") {
          staleVectors = true
          writeMeta("stale_vec", "1")
        }
      }
    }
    writeMeta("schema", SCHEMA_VERSION)
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      updated INTEGER,
      text TEXT,
      embedded INTEGER NOT NULL DEFAULT 0,
      UNIQUE(source, message_id)
    );
    -- The embedding pump asks for the oldest unembedded rows on every step; a
    -- covering index answers it without walking the message text.
    CREATE INDEX IF NOT EXISTS messages_embedded ON messages(embedded, id);
    CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
      text, content='messages', content_rowid='id',
      tokenize='porter unicode61 remove_diacritics 2'
    );
    CREATE TABLE IF NOT EXISTS source_state (
      name TEXT PRIMARY KEY,
      db_path TEXT,
      watermark INTEGER,
      -- Where the first pass stopped, and whether it ever finished. The index
      -- survives a schema change of its own, so these are added to an existing
      -- table rather than forcing a rebuild of the vectors.
      cursor INTEGER,
      backfilled INTEGER NOT NULL DEFAULT 0
    );
    -- The conversations the last reconcile saw in the source, so a deleted one
    -- can be subtracted rather than searched for.
    CREATE TABLE IF NOT EXISTS live_sessions (id TEXT PRIMARY KEY);
  `)

  // An index built before the rowid cursor existed gets the columns added in
  // place: a rebuild would throw away the vectors for no reason.
  const stateColumns = db.prepare("PRAGMA table_info(source_state)").all().map((column) => column.name)
  if (!stateColumns.includes("cursor")) db.exec("ALTER TABLE source_state ADD COLUMN cursor INTEGER")
  if (!stateColumns.includes("backfilled"))
    db.exec("ALTER TABLE source_state ADD COLUMN backfilled INTEGER NOT NULL DEFAULT 0")

  // The vector table must exist before the triggers below name it, so it is
  // created from the stored (or assumed) dimension and rebuilt if the model
  // turns out to produce a different width.
  vectorDims = Number(readMeta("embed_dims") ?? DEFAULT_DIMS) || DEFAULT_DIMS
  if (vectors) {
    if (staleVectors) {
      // The module is here this time, so the leftover table can go: its rowids
      // belonged to the previous schema's messages, so every vector is remade.
      db.exec("DROP TABLE IF EXISTS message_vec")
      db.exec("UPDATE messages SET embedded = 0")
      writeMeta("stale_vec", "0")
      console.log("[search] rebuilt the vector table left behind by a missing module")
    }
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS message_vec USING vec0(embedding float[${vectorDims}])`)
  }

  // `message_vec` is named only when it exists: a trigger body that refers to a
  // missing table fails at execution time, and vectors are optional.
  const vecDelete = vectors ? "DELETE FROM message_vec WHERE rowid = old.id;" : ""
  const vecUpdate = vectors ? "DELETE FROM message_vec WHERE rowid = new.id;" : ""

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO message_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO message_fts(message_fts, rowid, text) VALUES ('delete', old.id, old.text);
      ${vecDelete}
    END;
    -- Only a changed text invalidates the index entries: a watermark or
    -- timestamp update leaves both the FTS row and the vector alone.
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages
      WHEN old.text IS NOT new.text BEGIN
      INSERT INTO message_fts(message_fts, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO message_fts(rowid, text) VALUES (new.id, new.text);
      UPDATE messages SET embedded = 0 WHERE id = new.id;
      ${vecUpdate}
    END;
  `)

  writeMeta("embed_model", options.model ?? readMeta("embed_model") ?? "")
  writeMeta("embed_dims", vectorDims)

  return { db, vectors, readMeta, writeMeta }
}

/**
 * Recreate the vector table when the model (and so the vector width) changes.
 * Every vector is dropped and `embedded` reset, which makes the backfill
 * re-embed the whole corpus with the new model.
 */
function ensureVectorTable(dims, model) {
  if (!index || !vectorDims) return false
  const storedModel = index.prepare("SELECT value FROM meta WHERE key = 'embed_model'").get()?.value ?? ""
  const same = dims === vectorDims && (!storedModel || storedModel === model)
  const store = index.prepare(
    "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
  if (!same) {
    console.log(`[search] embedding model changed (${storedModel || "unknown"} → ${model}); rebuilding vectors`)
    index.exec("DROP TABLE IF EXISTS message_vec")
    index.exec(`CREATE VIRTUAL TABLE message_vec USING vec0(embedding float[${dims}])`)
    index.exec("UPDATE messages SET embedded = 0")
    vectorDims = dims
  }
  store.run("embed_model", model)
  store.run("embed_dims", String(dims))
  prepare()
  return !same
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

const getWatermark = (source) => statements.state.get(source)?.watermark ?? 0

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
  const startedAt = Date.now()
  return withSource(source, (db) => {
    const state = statements.state.get(source.name)
    const watermark = state?.watermark ?? 0
    const cursor = state?.cursor ?? 0
    const backfilled = Boolean(state?.backfilled)

    if (!backfilled) {
      // First pass: walk the source in rowid order. A brand-new source starts
      // its watermark here, so anything edited from this moment on is the
      // incremental pass's business.
      const start = state ? watermark : newestMessageUpdated(db)
      const rows = db
        .prepare(
          `SELECT m.rowid AS rowid, m.id AS message_id, m.session_id AS session_id,
                  m.type AS type, m.time_updated AS updated, m.data AS data
           FROM session_message m
           WHERE m.rowid > ? AND m.type IN ('user', 'assistant')
           ORDER BY m.rowid
           LIMIT ${PAGE}`,
        )
        .all(cursor)

      const more = rows.length === PAGE
      if (rows.length) storeRows(source, rows, repliesOf(db, source, rows))
      const last = rows.length ? rows[rows.length - 1].rowid : cursor
      statements.setState.run(source.name, source.path, start, last, more ? 0 : 1)
      lastSync[source.name] = { phase: "backfill", cursor: last, indexed: rows.length, took: Date.now() - startedAt }
      if (rows.length) console.log(`[search] ${source.name}: backfilled to row ${last} (${rows.length} rows)`)
      return more
    }

    const newest = newestMessageUpdated(db)
    if (newest <= watermark) return false

    const rows = db
      .prepare(
        `SELECT m.id AS message_id, m.session_id AS session_id, m.type AS type,
                m.time_updated AS updated, m.data AS data
         FROM session_message m
         WHERE m.type IN ('user', 'assistant') AND m.time_updated > ?
         ORDER BY m.time_updated, m.id
         LIMIT ${PAGE}`,
      )
      .all(watermark)

    if (rows.length) storeRows(source, rows, repliesOf(db, source, rows))

    const next = rows.length ? rows[rows.length - 1].updated : newest
    // A short page is the last one: rows written during the pass are > newest
    // and caught by the next poll.
    const more = rows.length === PAGE
    statements.setState.run(source.name, source.path, more ? next : Math.max(next, newest), cursor, 1)
    lastSync[source.name] = {
      phase: "incremental",
      watermark,
      newest,
      indexed: rows.length,
      next,
      took: Date.now() - startedAt,
    }
    if (rows.length) console.log(`[search] ${source.name}: indexed ${rows.length} messages (watermark ${next})`)
    return more
  })
}

/**
 * Write a page of source rows into the index.
 *
 * Messages whose searchable text is empty — a tool-only reply, an idle marker —
 * are skipped here rather than excluded by the source query: asking SQLite for
 * `length(text) > 0` would make it extract the JSON of every row in the table
 * before it could apply the limit, which is what made a rebuild take minutes.
 */
function storeRows(source, rows, replies = new Map()) {
  index.exec("BEGIN IMMEDIATE")
  try {
    for (const row of rows) {
      const text = messageText(row.type, row.data, replies.get(row.message_id))
      if (!text) continue
      statements.upsert.run(source.name, row.message_id, row.session_id, row.updated, text)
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
/* Embeddings                                                                  */
/* -------------------------------------------------------------------------- */

let embedding = false
let embedRetryAt = 0
let lastEmbed = {}

/** True when vectors can be written and read right now. */
const vectorsReady = () => Boolean(index && vectorDims && statements?.vecInsert && embeddings.status().ready)

/**
 * Embed and store one batch of messages. Returns true when more work is
 * waiting, false when the corpus is fully embedded or the batch failed.
 */
async function embedStep() {
  const rows = statements.embedBatch.all(EMBED_BATCH)
  if (rows.length === 0) return false

  let result
  try {
    result = await embeddings.embed(rows.map((row) => row.text))
  } catch (error) {
    lastEmbed = { error: String(error?.message ?? error), at: Date.now() }
    embedRetryAt = Date.now() + EMBED_RETRY_MS
    return false
  }

  index.exec("BEGIN IMMEDIATE")
  try {
    for (let i = 0; i < rows.length; i++) {
      const vector = result.vectors.subarray(i * result.dims, (i + 1) * result.dims)
      const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
      const rowid = BigInt(rows[i].id)
      statements.vecDelete.run(rowid)
      statements.vecInsert.run(rowid, bytes)
      statements.markEmbedded.run(rowid)
    }
    index.exec("COMMIT")
  } catch (error) {
    try {
      index.exec("ROLLBACK")
    } catch {
      /* the transaction is already gone */
    }
    lastEmbed = { error: String(error?.message ?? error), at: Date.now() }
    embedRetryAt = Date.now() + EMBED_RETRY_MS
    return false
  }

  lastEmbed = { error: null, at: Date.now(), batch: rows.length }
  return rows.length === EMBED_BATCH
}

/**
 * Drain the embedding backlog a batch at a time. Never awaited by a request:
 * the listener answers from whatever is already indexed, and hybrid search
 * falls back to BM25 while vectors are still being built.
 */
async function pumpEmbedding() {
  if (embedding || !vectorsReady()) return
  embedding = true
  try {
    while (listening) {
      const more = await embedStep()
      if (!more) break
      await new Promise((resolve) => setTimeout(resolve, EMBED_PAUSE_MS))
    }
  } catch (error) {
    lastError = String(error)
    console.error("[search] embedding failed:", error)
    embedRetryAt = Date.now() + EMBED_RETRY_MS
  } finally {
    embedding = false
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
  if (cached && Date.now() - cached.at < 5000) return cached.map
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

/**
 * Build a safe FTS5 MATCH expression: quoted terms joined by `op`.
 *
 * The last term is a prefix — the field searches as it is typed, so the word
 * under the cursor is usually half written ("qwen" for a reply that says
 * "Qwen3.8"), and an exact-token match would hide the conversation until the
 * reader typed the whole identifier. Earlier terms are complete words by the
 * time a space follows them and stay exact, which keeps them from matching
 * every word that merely starts the same way.
 */
function matchExpr(query, op) {
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .slice(0, 16)
  if (terms.length === 0) return null
  return terms
    .map((term, index) => `"${term.replaceAll('"', '""')}"${index === terms.length - 1 ? "*" : ""}`)
    .join(` ${op} `)
}

/**
 * One row per conversation, best message first, from the lexical retriever.
 * Returns them already ranked: the array index is the rank.
 */
function keywordRanked(query, source, directory, allow) {
  // A directory scope can push a project's matches past a small candidate
  // window, so widen it when filtering.
  const candidates = directory ? 5000 : 2000

  // Prefer sessions matching every term; fall back to any term.
  let hits = statements.search.all(matchExpr(query, "AND") ?? "", source.name, candidates)
  if (hits.length === 0) hits = statements.search.all(matchExpr(query, "OR") ?? "", source.name, candidates)

  const meta = sessions(source)
  const best = new Map()
  for (const hit of hits) {
    const info = meta.get(hit.session_id)
    if (!info) continue // deleted session or subagent
    if (directory && info.directory !== directory) continue
    if (!visibleDirectory(info.directory, allow)) continue
    const current = best.get(hit.session_id)
    if (!current) {
      best.set(hit.session_id, {
        score: hit.score,
        snippet: hit.snippet,
        messageID: hit.message_id,
        count: 1,
      })
      continue
    }
    // Every matching message is evidence of how strongly the conversation
    // matches, even though only the best one names its score and snippet.
    current.count++
    if (hit.score < current.score) {
      current.score = hit.score
      current.snippet = hit.snippet
      current.messageID = hit.message_id
    }
  }

  return [...best.entries()]
    .sort((a, b) => a[1].score - b[1].score)
    .map(([sessionID, hit]) => ({ sessionID, ...hit }))
}

/**
 * One row per conversation, nearest message first, from the embedding
 * retriever. Distances are cosine-derived (vectors are normalized before they
 * are stored), so smaller is closer.
 */
async function vectorRanked(query, source, directory, allow) {
  if (!vectorsReady()) return []
  let vector
  try {
    const embedded = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("query embedding timed out")),
        QUERY_EMBED_TIMEOUT_MS,
      )
      embeddings.embed([query]).then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
    vector = Buffer.from(embedded.vectors.buffer, embedded.vectors.byteOffset, embedded.vectors.byteLength)
  } catch (error) {
    lastEmbed = { error: String(error?.message ?? error), at: Date.now() }
    return null // the retriever failed, which is not the same as "nothing found"
  }

  const hits = statements.vecSearch.all(vector, VECTOR_K)
  const meta = sessions(source)
  const best = new Map()
  for (const hit of hits) {
    const info = meta.get(hit.session_id)
    if (!info) continue
    if (directory && info.directory !== directory) continue
    if (!visibleDirectory(info.directory, allow)) continue
    const current = best.get(hit.session_id)
    if (!current) {
      best.set(hit.session_id, {
        distance: hit.distance,
        snippet: head(hit.text),
        messageID: hit.message_id,
        count: 1,
      })
      continue
    }
    // How many of the nearest messages this conversation contributed: more
    // than one is a conversation that is *about* the query's subject.
    current.count++
    if (hit.distance < current.distance) {
      current.distance = hit.distance
      current.snippet = head(hit.text)
      current.messageID = hit.message_id
    }
  }

  return [...best.entries()]
    .sort((a, b) => a[1].distance - b[1].distance)
    .map(([sessionID, hit]) => ({ sessionID, ...hit }))
}

/** The opening of a message, collapsed to one line — the vector hit's snippet. */
function head(text, length = 200) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim()
  if (flat.length <= length) return flat
  const cut = flat.lastIndexOf(" ", length)
  return `${flat.slice(0, cut > length * 0.6 ? cut : length)}…`
}

/**
 * Reciprocal rank fusion: each retriever contributes 1/(k + rank) to a
 * conversation, so agreement between the two outranks a strong showing in one.
 * Ranks, not scores, are combined — that is what makes a negative BM25 and a
 * cosine distance comparable without tuning.
 */
function fuse(keyword, vector) {
  const fused = new Map()
  const add = (entry, weight) => {
    const lexical = entry.distance == null
    const current = fused.get(entry.sessionID)
    if (current) {
      current.score += weight
      // A lexical snippet carries the matched terms, so it wins over the
      // opening of a vector hit.
      if (!current.snippet && entry.snippet) current.snippet = entry.snippet
      if (!lexical) {
        current.distance = entry.distance
        current.vectorCount = entry.count
      } else {
        current.bm25 = entry.score
        current.lexicalCount = entry.count
      }
      return
    }
    fused.set(entry.sessionID, {
      sessionID: entry.sessionID,
      score: weight,
      snippet: entry.snippet,
      bm25: lexical ? entry.score : undefined,
      distance: entry.distance,
      lexicalCount: lexical ? entry.count : undefined,
      vectorCount: lexical ? undefined : entry.count,
    })
  }

  keyword.forEach((entry, rank) => add(entry, 1 / (RRF_K + rank + 1)))
  vector.forEach((entry, rank) => add(entry, 1 / (RRF_K + rank + 1)))
  return [...fused.values()].sort((a, b) => b.score - a.score)
}

/**
 * The semantic list as fusion should see it: the conversations that are close
 * to the best one, and no more of them than the caller asked to see. Without
 * this a query with one exact match would come back with thirty conversations
 * that merely share its subject.
 */
function trimVector(ranked, limit) {
  if (ranked.length === 0) return ranked
  const best = ranked[0].distance
  return ranked.filter((entry) => entry.distance <= best + VECTOR_WINDOW).slice(0, limit)
}

/**
 * Answer one search. `mode` is the retriever asked for; the returned `mode` is
 * the one that actually ran, so a caller can tell hybrid from a BM25 fallback.
 */
async function search(query, source, limit, directory, requested = DEFAULT_MODE, allow = null) {
  const trimmed = query.trim()
  if (!trimmed) return { mode: requested, results: [] }

  const vectors = vectorsReady()
  const requestedMode = ["keyword", "vector", "hybrid"].includes(requested) ? requested : DEFAULT_MODE
  if (requestedMode === "vector" && !vectors) {
    const error = new Error("vector index not ready")
    error.status = 409
    throw error
  }

  const mode = requestedMode === "hybrid" && !vectors ? "keyword" : requestedMode

  // The vector half waits on the embedding worker, so it is started first and
  // the (synchronous) lexical half runs while that request is in flight.
  const semanticPending = mode === "keyword" ? null : vectorRanked(trimmed, source, directory, allow)
  const lexical = mode === "vector" ? [] : keywordRanked(trimmed, source, directory, allow)
  const semantic = semanticPending ? await semanticPending : []
  // A retriever that failed is not a retriever that found nothing: a hybrid
  // answer that lost its semantic half says so rather than pretending.
  if (mode === "hybrid" && semantic === null) {
    return {
      mode: "keyword",
      results: finish(
        lexical.slice(0, limit).map((entry) => ({
          sessionID: entry.sessionID,
          score: entry.score,
          bm25: entry.score,
          lexicalCount: entry.count,
          snippet: entry.snippet,
        })),
        source,
      ),
    }
  }

  // Both lists are cut to the number of answers the caller asked for: a
  // retriever's tail is not evidence, and a deeper lexical list would otherwise
  // fill every slot and bury the semantic answer that was the point of hybrid.
  const depth = limit
  // A hybrid answer with no lexical hit has nothing to say that it can call a
  // match: the semantic nearest neighbours of a query whose words occur
  // nowhere in scope are the corpus's background, an identifier no
  // conversation mentions sitting no closer than gibberish. They are still
  // worth offering — "water" for "liquid" is found by meaning alone — but as a
  // short, explicitly approximate list, never as results that claim a match.
  const approximate = mode === "hybrid" && lexical.length === 0 && semantic.length > 0
  const semanticHits = approximate
    ? trimVector(semantic, Math.min(limit, APPROXIMATE_LIMIT))
    : trimVector(semantic, limit)
  const ranked =
    mode === "keyword"
      ? lexical.map((entry) => ({
          sessionID: entry.sessionID,
          score: entry.score,
          bm25: entry.score,
          lexicalCount: entry.count,
          snippet: entry.snippet,
        }))
      : mode === "vector"
        ? semantic.map((entry) => ({
            sessionID: entry.sessionID,
            score: entry.distance,
            distance: entry.distance,
            vectorCount: entry.count,
            snippet: entry.snippet,
          }))
        : fuse(lexical.slice(0, depth), semanticHits)

  return { mode, approximate, results: finish(ranked.slice(0, limit), source) }
}

/** Turn fused or single-retriever entries into the API's result rows. */
function finish(entries, source) {
  const meta = sessions(source)
  return entries.flatMap((entry) => {
    const info = meta.get(entry.sessionID)
    if (!info) return []
    return [
      {
        source: source.name,
        sessionID: entry.sessionID,
        title: info.title,
        directory: info.directory,
        updated: info.updated,
        score: entry.score,
        bm25: entry.bm25,
        distance: entry.distance,
        lexicalCount: entry.lexicalCount,
        vectorCount: entry.vectorCount,
        snippet: entry.snippet,
      },
    ]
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

/** How much of the corpus has a vector, for /health and /search's envelope. */
let vectorStateCache = { at: 0, value: null }
function vectorState() {
  // Two counts over the whole corpus, on the keystroke path: a second of
  // staleness costs nothing and saves the scan.
  if (vectorStateCache.value && Date.now() - vectorStateCache.at < 1000) return vectorStateCache.value
  const done = statements?.vecDone?.get()?.n ?? 0
  const pending = statements?.vecPending?.get()?.n ?? 0
  const embedding = embeddings.status()
  const value = {
    ready: vectorsReady(),
    indexed: done,
    pending,
    model: embedding.model,
    dims: vectorDims,
    error: embedding.error,
  }
  vectorStateCache = { at: Date.now(), value }
  return value
}

async function handle(request, response) {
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
      vector: vectorState(),
      embedding: embeddings.status(),
    })
  }

  if (pathname === "/sessions") {
    const source = resolveSource(url.searchParams.get("source"))
    if (!source) return sendJSON(request, response, 400, { error: "unknown or ambiguous source" })
    const directory = url.searchParams.get("directory") || undefined
    const includePrivate = url.searchParams.get("includePrivate") || undefined
    const allow = allowanceFor(directory, includePrivate)
    const limit = Math.min(50000, Math.max(1, Number(url.searchParams.get("limit") ?? 2000) || 2000))
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0)
    const all = [...sessions(source).entries()]
      .filter(([, meta]) => !directory || meta.directory === directory)
      .filter(([, meta]) => visibleDirectory(meta.directory, allow))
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
    const memory = process.memoryUsage()
    return sendJSON(request, response, 200, {
      polls,
      lastError,
      lastSync,
      lastPrune,
      lastEmbed,
      embedding: embeddings.status(),
      vector: vectorState(),
      memory: {
        rss: Math.round(memory.rss / 1e6),
        heap: Math.round(memory.heapUsed / 1e6),
        external: Math.round(memory.external / 1e6),
      },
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
    const includePrivate = url.searchParams.get("includePrivate") || undefined
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20))
    const mode = url.searchParams.get("mode") || DEFAULT_MODE
    const answer = await search(q, source, limit, directory, mode, allowanceFor(directory, includePrivate))
    return sendJSON(request, response, 200, {
      mode: answer.mode,
      requested: mode,
      approximate: Boolean(answer.approximate),
      results: answer.results,
      vector: vectorState(),
    })
  }

  return sendJSON(request, response, 404, { error: "not found" })
}

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Prepare every statement the service uses. Rebuilt whenever the vector table
 * is recreated, since a prepared statement cannot outlive its schema.
 */
function prepare() {
  const hasVectors = Boolean(vectorDims)
  statements = {
    state: index.prepare("SELECT watermark, cursor, backfilled FROM source_state WHERE name = ?"),
    setState: index.prepare(
      `INSERT INTO source_state(name, db_path, watermark, cursor, backfilled) VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         db_path = excluded.db_path, watermark = excluded.watermark,
         cursor = excluded.cursor, backfilled = excluded.backfilled`,
    ),
    upsert: index.prepare(
      `INSERT INTO messages(source, message_id, session_id, updated, text) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source, message_id) DO UPDATE SET
         session_id = excluded.session_id, updated = excluded.updated, text = excluded.text`,
    ),
    parts: index.prepare("SELECT count(*) AS n FROM messages WHERE source = ?"),
    search: index.prepare(
      `SELECT m.source AS source, m.session_id AS session_id, m.message_id AS message_id,
              bm25(message_fts) AS score,
              snippet(message_fts, 0, '', '', ' … ', 14) AS snippet
       FROM message_fts JOIN messages m ON m.id = message_fts.rowid
       WHERE message_fts MATCH ? AND m.source = ?
       ORDER BY score
       LIMIT ?`,
    ),
    vecPending: index.prepare("SELECT count(*) AS n FROM messages WHERE embedded = 0"),
    vecDone: index.prepare("SELECT count(*) AS n FROM messages WHERE embedded = 1"),
    embedBatch: index.prepare("SELECT id, text FROM messages WHERE embedded = 0 ORDER BY id LIMIT ?"),
    markEmbedded: index.prepare("UPDATE messages SET embedded = 1 WHERE id = ?"),
    insertLive: index.prepare("INSERT OR IGNORE INTO live_sessions(id) VALUES (?)"),
    clearLive: index.prepare("DELETE FROM live_sessions"),
    deleteOrphans: index.prepare(
      "DELETE FROM messages WHERE source = ? AND session_id NOT IN (SELECT id FROM live_sessions)",
    ),
    vecInsert: hasVectors ? index.prepare("INSERT INTO message_vec(rowid, embedding) VALUES (?, ?)") : null,
    vecDelete: hasVectors ? index.prepare("DELETE FROM message_vec WHERE rowid = ?") : null,
    vecSearch: hasVectors
      ? index.prepare(
          `SELECT m.session_id AS session_id, m.id AS message_id, m.text AS text, v.distance AS distance
           FROM message_vec v JOIN messages m ON m.id = v.rowid
           WHERE v.embedding MATCH ? AND k = ?
           ORDER BY v.distance`,
        )
      : null,
  }
}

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
  partTableCache.clear()

  const embedSettings = embeddings.settings()
  const opened = openIndex(dbFile, { model: embedSettings.enabled ? embedSettings.model : "" })
  index = opened.db
  if (!opened.vectors) vectorDims = 0
  prepare()

  server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      lastError = String(error)
      // A 4xx is the caller's mistake (a mode that has no index behind it yet),
      // not a service fault, so it is answered without a stack trace.
      if (!error?.status || error.status >= 500) console.error("[search] request failed:", error)
      if (!response.headersSent) sendJSON(request, response, error?.status ?? 500, { error: error?.message ?? "internal error" })
      else response.end()
    })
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
        pollTimer = setInterval(() => {
          polls++
          queueSync()
          if (PRUNE_MS > 0 && polls % Math.max(1, Math.round(PRUNE_MS / POLL_MS)) === 0) pruneAll()
          if (vectorsReady() && Date.now() >= embedRetryAt) void pumpEmbedding()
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
        // A carried-over index may hold conversations deleted while the app was
        // closed; the first reconcile is a full sweep and clears them. It runs
        // after the window is told the service is up: nothing on screen waits
        // for it, and it is the only step that touches every conversation.
        setImmediate(() => pruneAll())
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

  // Vectors load behind the listener: until the model answers, search is BM25
  // and /health says so. A failure here costs the semantic half, not the app.
  if (opened.vectors && embedSettings.enabled) {
    void embeddings
      .start()
      .then((state) => {
        if (!listening) return
        if (state.dims && state.dims !== vectorDims) ensureVectorTable(state.dims, state.model)
        else {
          index
            .prepare("INSERT INTO meta(key, value) VALUES('embed_model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run(state.model)
        }
        console.log(`[search] ${vectorDims}-d vectors enabled`)
        void pumpEmbedding()
      })
      .catch((error) => {
        console.warn("[search] vectors unavailable, search stays lexical:", error?.message ?? error)
      })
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
  await embeddings.stop()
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
    vectorDims = 0
  }
}

module.exports = { start, stop, PORT, PREFIX }
