/**
 * Conversation content search: the client for the hybrid index the Electron
 * main process keeps over opencode's own database (`electron/search-service.cjs`).
 *
 * Two retrievers answer one question: FTS5/BM25 over the message words and
 * sqlite-vec over local embeddings of the same text. `hybrid` fuses their
 * rankings; `keyword` and `vector` ask for one alone. The engine used to be a
 * standalone `opencode-search` service shared with other clients; it now runs
 * inside the Studio, and the renderer reaches it through its own origin under
 * `/search-api` (proxied by Vite in development and by the static server in a
 * packaged run). The stored URL is still honoured, so a browser page can point
 * at another instance, but nothing has to be configured for search to work.
 */

export type SearchMode = "hybrid" | "keyword" | "vector"

export interface ContentHit {
  /** Source the hit came from, when the service reports it. */
  source?: string
  sessionID: string
  title: string
  directory: string
  updated: number
  /** The ranking score of the retriever that answered: BM25 (negative), a
   *  cosine distance (lower is closer) or a fused rank score (higher is better). */
  score?: number
  /** The lexical retriever's score, when it contributed to this hit. */
  bm25?: number
  /** The embedding retriever's distance, when it contributed to this hit. */
  distance?: number
  /** Matching messages of this conversation the lexical retriever found. */
  lexicalCount?: number
  /** This conversation's messages among the embedding's nearest neighbours. */
  vectorCount?: number
  snippet?: string
}

/** How much of the corpus has a vector yet. */
export interface VectorState {
  ready: boolean
  indexed: number
  pending: number
  model?: string
  dims?: number
  error?: string | null
}

export interface SearchAnswer {
  /** The retriever that actually ran; a hybrid request degrades to keyword. */
  mode: SearchMode
  results: ContentHit[]
  /**
   * No indexed word matched, so `results` are the embedding's nearest
   * neighbours — offered as "closest by meaning", not as matches.
   */
  approximate?: boolean
  vector?: VectorState
}

export interface SearchSourceHealth {
  name: string
  db: string
  parts: number
  sessions: number
  watermark: number
}

export interface SearchHealth {
  ok: boolean
  /** Indexed parts for the configured source. */
  parts: number
  /** Conversations known for the configured source. */
  sessions: number
  sources: SearchSourceHealth[]
  /** How much of the corpus has a vector, when the service reports it. */
  vector?: VectorState
}

export interface SessionPage {
  /** Total conversations the service knows about for the source. */
  total: number
  /** The slice of conversations for this page (newest first). */
  results: ContentHit[]
}

export interface SearchClientOptions {
  /** localStorage key holding a user-overridden service URL. */
  storageKey: string
  /** Service URL used when nothing is stored. */
  defaultURL?: string
  /** Which source to query. Omit to let the service pick (single-source setups). */
  source?: string
}

/** Same origin, through the proxy the app serves. */
const DEFAULT_URL = "/search-api"

export function createSearchClient(options: SearchClientOptions) {
  const { storageKey, source } = options
  const defaultURL = options.defaultURL ?? DEFAULT_URL

  function searchURL(): string {
    return localStorage.getItem(storageKey)?.trim() || defaultURL
  }

  function setSearchURL(url: string) {
    const value = url.trim()
    if (value) localStorage.setItem(storageKey, value)
    else localStorage.removeItem(storageKey)
  }

  function endpoint(path: string, params: Record<string, string | number | undefined>): URL {
    // `searchURL()` is a path on the app's own origin by default; resolving it
    // against `location.origin` keeps that path prefix, which a bare absolute
    // path (`new URL("/search", base)`) would drop.
    const url = new URL(`${searchURL().replace(/\/$/, "")}${path}`, window.location.origin)
    if (source) url.searchParams.set("source", source)
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    return url
  }

  async function request<T>(
    path: string,
    params: Record<string, string | number | undefined>,
    timeout: number,
  ): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const res = await fetch(endpoint(path, params), { signal: controller.signal })
      if (!res.ok) throw new Error(`${path} failed: ${res.status}`)
      return (await res.json()) as T
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Query content search, optionally scoped to a project directory.
   *
   * `includePrivate` names the one private project whose conversations this
   * answer may contain — the app passes its open project, so searching from a
   * private project finds it while searching from anywhere else does not. The
   * service honors it only for a directory that is actually private.
   */
  async function searchContent(
    query: string,
    limit = 30,
    directory?: string,
    mode: SearchMode = "hybrid",
    includePrivate?: string,
  ): Promise<SearchAnswer> {
    // The request waits on the embedding worker, which may be mid-batch over
    // the backfill; a busy local index can outlast a short deadline without
    // the service being down. Offline is decided by the health probe, not by
    // one slow answer.
    const data = await request<{
      mode?: SearchMode
      results?: ContentHit[]
      approximate?: boolean
      vector?: VectorState
    }>("/search", { q: query, limit, directory, mode, includePrivate }, 10000)
    return {
      mode: data.mode ?? mode,
      results: data.results ?? [],
      approximate: Boolean(data.approximate),
      vector: data.vector,
    }
  }

  /** Health of the service, narrowed to the configured source. */
  async function searchHealth(timeout = 5000): Promise<SearchHealth | null> {
    try {
      const data = await request<{ ok: boolean; sources?: SearchSourceHealth[]; vector?: VectorState }>(
        "/health",
        {},
        timeout,
      )
      const sources = data.sources ?? []
      const mine = source ? sources.find((entry) => entry.name === source) : sources[0]
      return { ok: data.ok, parts: mine?.parts ?? 0, sessions: mine?.sessions ?? 0, sources, vector: data.vector }
    } catch {
      return null
    }
  }

  /** Whether the content-search service is reachable. */
  async function searchReachable(timeout = 1500): Promise<boolean> {
    return (await searchHealth(timeout)) != null
  }

  /**
   * One page of conversations (newest first), optionally scoped to a directory,
   * with the same `includePrivate` rule as `searchContent`.
   */
  async function listSessionsPage(
    offset = 0,
    limit = 2000,
    timeout = 5000,
    directory?: string,
    includePrivate?: string,
  ): Promise<SessionPage> {
    const data = await request<{ total?: number; results?: ContentHit[] }>(
      "/sessions",
      { limit, offset, directory, includePrivate },
      timeout,
    )
    const results = data.results ?? []
    return { total: data.total ?? results.length, results }
  }

  /** List every conversation (newest first) by paging through the service. */
  async function listAllSessions(
    pageSize = 2000,
    directory?: string,
    includePrivate?: string,
  ): Promise<SessionPage> {
    const first = await listSessionsPage(0, pageSize, 5000, directory, includePrivate)
    const results = [...first.results]
    while (results.length < first.total && first.results.length > 0) {
      let page: SessionPage
      try {
        page = await listSessionsPage(results.length, pageSize, 5000, directory, includePrivate)
      } catch {
        break // Service hiccup mid-way: keep what we already have.
      }
      if (page.results.length === 0) break
      results.push(...page.results)
    }
    return { total: first.total, results }
  }

  return {
    searchURL,
    setSearchURL,
    searchContent,
    searchHealth,
    searchReachable,
    listSessionsPage,
    listAllSessions,
  }
}

export type SearchClient = ReturnType<typeof createSearchClient>

const client = createSearchClient({
  storageKey: "opencode-projects-studio.search-url",
  source: "opencode",
})

export const { searchURL, setSearchURL, searchContent, searchHealth, searchReachable, listSessionsPage, listAllSessions } =
  client
