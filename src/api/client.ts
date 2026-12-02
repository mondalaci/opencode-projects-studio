import type {
  AgentInfo,
  CommandInfo,
  DataEnvelope,
  CredentialEntry,
  FormDetail,
  FormInfo,
  IntegrationAttempt,
  IntegrationAttemptStatus,
  IntegrationCommandAttempt,
  IntegrationCommandAttemptStatus,
  IntegrationInfo,
  ListEnvelope,
  LocationInfo,
  McpServer,
  ModelInfo,
  ModelRef,
  PermissionRequest,
  PermissionReply,
  ProjectID,
  ProjectInfo,
  ProviderInfo,
  ServerConfig,
  ServerEvent,
  ServerInfo,
  SessionID,
  SessionInfo,
  SessionMessage,
  SessionStatsInfo,
  SkillInfo,
} from "./types"

export interface Credentials {
  username: string
  password: string
}

export class ServerError extends Error {
  constructor(
    public status: number,
    public statusText: string,
    public body: string,
  ) {
    super(`HTTP ${status} ${statusText}${body ? `: ${body.slice(0, 300)}` : ""}`)
    this.name = "ServerError"
  }

  get unauthorized() {
    return this.status === 401
  }

  /**
   * The server's answer when a directory has no location: `LocationNotFoundError`.
   *
   * A project whose folder has been removed is the one failure the app has to
   * tell apart from the rest — the server's project list can carry a stale row
   * that still presents it as healthy, so this 404 is the only reliable word on
   * it. Anything else (a timeout, an unreachable server) is not evidence that a
   * folder is gone.
   */
  get locationNotFound() {
    return this.status === 404 && this.body.includes("LocationNotFoundError")
  }
}

export interface RequestOptions {
  method?: string
  /** Instance directory (project) to scope the request to (`?location[directory]=`). */
  directory?: string
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  signal?: AbortSignal
  headers?: Record<string, string>
  /** Override the default request deadline in ms; `0` disables it. */
  timeoutMs?: number
}

/**
 * A request that never settles keeps its socket open forever, and a handful of
 * those exhaust the browser's per-origin connection pool. Giving each request a
 * deadline keeps a stalled response from wedging the whole origin.
 */
const DEFAULT_TIMEOUT_MS = 30_000

function withDeadline(signal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController()
  const timer =
    timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs} ms`)), timeoutMs)
      : undefined
  const forward = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) forward()
    else signal.addEventListener("abort", forward, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener("abort", forward)
    },
  }
}

export interface PromptInput {
  text?: string
  files?: Array<{ uri: string; name?: string; mention?: { start: number; end: number; text: string } }>
  agents?: Array<{ name: string }>
  skills?: Array<{ id: string; name: string }>
  metadata?: Record<string, unknown>
  messageID?: string
}

/**
 * The largest page of messages the endpoint will return.
 *
 * It refuses anything above this (`Expected a value less than or equal to 200`),
 * and its own default is fifty — a quarter of it. Reading a conversation whole is
 * a walk of these pages, so the size is what decides whether a long one costs a
 * dozen round trips or three.
 */
const MESSAGE_PAGE_MAX = 200

/**
 * Thin client over the opencode **v2** HTTP API (`/api/*`).
 *
 * Auth is HTTP Basic; the server always requires it. Instance-scoped endpoints
 * accept a `directory` query parameter that selects the project instance, which
 * is how one server multiplexes many projects.
 */
export class ServerClient {
  readonly origin: string
  private authHeader?: string

  constructor(origin: string, credentials?: Credentials) {
    this.origin = origin.replace(/\/+$/, "")
    if (credentials?.password) {
      const token = btoa(`${credentials.username || "opencode"}:${credentials.password}`)
      this.authHeader = `Basic ${token}`
    }
  }

  private url(path: string, opts?: RequestOptions): string {
    const url = new URL(this.origin + path)
    // Instance-scoped endpoints (form, permission/request, config, model, fs,
    // vcs, ...) select the project with a `location` **deep object**:
    // `?location[directory]=/path`. A flat `?directory=` is ignored by them and
    // falls back to the server's own directory — which made the pending
    // form/permission lists look empty and cleared live "blocked" dots. The one
    // endpoint that wants the flat form is `/api/session` (the list), which
    // passes it through `query` instead.
    if (opts?.directory) url.searchParams.set("location[directory]", opts.directory)
    for (const [key, value] of Object.entries(opts?.query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
    }
    return url.toString()
  }

  private headers(extra?: Record<string, string>, body?: unknown): HeadersInit {
    const headers: Record<string, string> = { Accept: "application/json", ...extra }
    if (this.authHeader) headers.Authorization = this.authHeader
    if (body !== undefined) headers["Content-Type"] = "application/json"
    return headers
  }

  async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const { signal, cleanup } = withDeadline(opts.signal, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    try {
      const res = await fetch(this.url(path, opts), {
        method: opts.method ?? "GET",
        headers: this.headers(opts.headers, opts.body),
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal,
      })
      if (!res.ok) {
        const body = await res.text().catch(() => "")
        throw new ServerError(res.status, res.statusText, body)
      }
      if (res.status === 204) return undefined as T
      const text = await res.text()
      if (!text) return undefined as T
      return JSON.parse(text) as T
    } finally {
      cleanup()
    }
  }

  /* ------------------------------ health/config ----------------------------- */

  /** Server build info; doubles as the reachability/auth probe. */
  info(signal?: AbortSignal) {
    return this.request<ServerInfo>("/api/info", { signal })
  }

  location(opts: RequestOptions = {}) {
    return this.request<LocationInfo>("/api/location", opts)
  }

  /**
   * The directories the server has currently materialized ("loaded locations").
   *
   * This is exactly the set that can hold a pending permission or question: a
   * block exists only while a turn is live, and a live turn pins its location —
   * so it is the complete set to repair the blocked flags from. Listing it boots
   * nothing (it reads the loaded set; it does not touch a directory), which is
   * what makes a repair pass over it free. The endpoint is the server's debug
   * one, and is unsupported API surface, so callers must tolerate a failure.
   */
  async loadedLocations(opts: RequestOptions = {}): Promise<string[]> {
    const res = await this.request<Array<{ directory?: string }>>("/api/debug/location", opts)
    return (res ?? [])
      .map((entry) => entry.directory)
      .filter((directory): directory is string => Boolean(directory))
  }

  async config(opts: RequestOptions = {}): Promise<ServerConfig> {
    // `/api/config` returns an array of config documents; flatten to the first
    // document's info, which is the merged user config.
    const docs = await this.request<Array<{ type?: string; path?: string; info?: ServerConfig }>>("/api/config", opts)
    return (Array.isArray(docs) ? docs.find((doc) => doc?.info)?.info : undefined) ?? {}
  }

  /**
   * List the known projects.
   *
   * Archived projects — those whose folder no longer exists on the server — are
   * excluded unless `archived=true` is asked for. The sidebar shows them dimmed
   * rather than dropping them, so the request always asks.
   */
  async projects(opts: RequestOptions = {}): Promise<ProjectInfo[]> {
    return this.request<ProjectInfo[]>("/api/project", {
      ...opts,
      query: { archived: "true", ...opts.query },
    })
  }

  async agents(opts: RequestOptions = {}): Promise<AgentInfo[]> {
    const res = await this.request<DataEnvelope<AgentInfo[]>>("/api/agent", opts)
    return res?.data ?? []
  }

  async providers(opts: RequestOptions = {}): Promise<ProviderInfo[]> {
    const res = await this.request<DataEnvelope<ProviderInfo[]>>("/api/provider", opts)
    return res?.data ?? []
  }

  async models(opts: RequestOptions = {}): Promise<ModelInfo[]> {
    const res = await this.request<DataEnvelope<ModelInfo[]>>("/api/model", opts)
    return res?.data ?? []
  }

  async skills(opts: RequestOptions = {}): Promise<SkillInfo[]> {
    const res = await this.request<DataEnvelope<SkillInfo[]>>("/api/skill", opts)
    return res?.data ?? []
  }

  /**
   * The slash commands registered for a project.
   *
   * These are the ones the server can run itself — its own built-ins, the
   * project's `commands/` files and its MCP prompts — and the only names
   * `runCommand` below accepts.
   */
  async commands(opts: RequestOptions = {}): Promise<CommandInfo[]> {
    const res = await this.request<DataEnvelope<CommandInfo[]>>("/api/command", opts)
    return res?.data ?? []
  }

  /* ------------------------------ mcp servers ------------------------------ */

  /** The MCP servers of a project, with the connection state of each. */
  async mcpServers(opts: RequestOptions = {}): Promise<McpServer[]> {
    const res = await this.request<DataEnvelope<McpServer[]>>("/api/mcp", opts)
    return res?.data ?? []
  }

  /** Open a server, which is what a server waiting on a login can never do. */
  async mcpConnect(server: string, opts: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(`/api/experimental/mcp/${encodeURIComponent(server)}/connect`, {
      ...opts,
      method: "POST",
    })
  }

  async mcpDisconnect(server: string, opts: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(`/api/experimental/mcp/${encodeURIComponent(server)}/disconnect`, {
      ...opts,
      method: "POST",
    })
  }

  /* ------------------------------ integrations ----------------------------- */

  /**
   * Every integration the server knows, with the ways each can be connected.
   *
   * These are the model providers and the MCP servers that sign in through an
   * integration of their own. The TUI's `/connect` dialog lists them.
   */
  async integrations(opts: RequestOptions = {}): Promise<IntegrationInfo[]> {
    const res = await this.request<DataEnvelope<IntegrationInfo[]>>("/api/integration", opts)
    return res?.data ?? []
  }

  /**
   * An integration and the ways it can be connected.
   *
   * A remote MCP server that wants a login registers one of its own, so this is
   * how the sign-in method for such a server is found.
   */
  async integration(integrationID: string, opts: RequestOptions = {}): Promise<IntegrationInfo | null> {
    const res = await this.request<DataEnvelope<IntegrationInfo>>(
      `/api/integration/${encodeURIComponent(integrationID)}`,
      opts,
    )
    return res?.data ?? null
  }

  /**
   * Begin an OAuth sign-in.
   *
   * The server listens on its own loopback port for the provider's callback, so
   * the returned `url` only has to be opened: the attempt completes without the
   * client's help unless it comes back in `code` mode.
   */
  async oauthConnect(
    integrationID: string,
    methodID: string,
    opts: RequestOptions = {},
  ): Promise<IntegrationAttempt | null> {
    const res = await this.request<DataEnvelope<IntegrationAttempt>>(
      `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth`,
      { ...opts, method: "POST", body: { methodID } },
    )
    return res?.data ?? null
  }

  async oauthStatus(
    integrationID: string,
    attemptID: string,
    opts: RequestOptions = {},
  ): Promise<IntegrationAttemptStatus | null> {
    const res = await this.request<DataEnvelope<IntegrationAttemptStatus>>(
      `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`,
      opts,
    )
    return res?.data ?? null
  }

  /** Hand back the code a `code`-mode attempt is waiting on. */
  async oauthComplete(
    integrationID: string,
    attemptID: string,
    code: string | null,
    opts: RequestOptions = {},
  ): Promise<void> {
    await this.request<unknown>(
      `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}/complete`,
      { ...opts, method: "POST", body: { code } },
    )
  }

  /** Give up on an attempt, so the server stops listening for its callback. */
  async oauthCancel(integrationID: string, attemptID: string, opts: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(
      `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`,
      { ...opts, method: "DELETE" },
    )
  }

  /** Store an API key as a new connection of an integration. */
  async integrationConnectKey(
    integrationID: string,
    key: string,
    opts: RequestOptions & { answer?: Record<string, unknown> } = {},
  ): Promise<void> {
    const { answer, ...rest } = opts
    await this.request<unknown>(`/api/integration/${encodeURIComponent(integrationID)}/connect/key`, {
      ...rest,
      method: "POST",
      body: answer ? { key, answer } : { key },
    })
  }

  /** Connect through a method the server completes without a browser round trip. */
  async integrationConnectExternal(
    integrationID: string,
    methodID: string,
    opts: RequestOptions & { answer?: Record<string, unknown> } = {},
  ): Promise<void> {
    const { answer, ...rest } = opts
    await this.request<unknown>(`/api/integration/${encodeURIComponent(integrationID)}/connect/external`, {
      ...rest,
      method: "POST",
      body: answer ? { methodID, answer } : { methodID },
    })
  }

  /** Begin a command-method sign-in, which the server runs as a child process. */
  async integrationCommandConnect(
    integrationID: string,
    methodID: string,
    opts: RequestOptions = {},
  ): Promise<IntegrationCommandAttempt | null> {
    const res = await this.request<DataEnvelope<IntegrationCommandAttempt>>(
      `/api/integration/${encodeURIComponent(integrationID)}/connect/command`,
      { ...opts, method: "POST", body: { methodID } },
    )
    return res?.data ?? null
  }

  async integrationCommandStatus(
    integrationID: string,
    attemptID: string,
    opts: RequestOptions = {},
  ): Promise<IntegrationCommandAttemptStatus | null> {
    const res = await this.request<DataEnvelope<IntegrationCommandAttemptStatus>>(
      `/api/integration/${encodeURIComponent(integrationID)}/connect/command/${encodeURIComponent(attemptID)}`,
      opts,
    )
    return res?.data ?? null
  }

  async integrationCommandCancel(integrationID: string, attemptID: string, opts: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(
      `/api/integration/${encodeURIComponent(integrationID)}/connect/command/${encodeURIComponent(attemptID)}`,
      { ...opts, method: "DELETE" },
    )
  }

  /* ------------------------------- credentials ------------------------------ */

  /** Every stored credential, including which one each integration is using. */
  async credentials(opts: RequestOptions = {}): Promise<CredentialEntry[]> {
    const res = await this.request<DataEnvelope<CredentialEntry[]>>("/api/credential", opts)
    return res?.data ?? []
  }

  async credentialRename(credentialID: string, label: string, opts: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(`/api/credential/${encodeURIComponent(credentialID)}`, {
      ...opts,
      method: "PATCH",
      body: { label },
    })
  }

  async credentialActivate(credentialID: string, opts: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(`/api/credential/${encodeURIComponent(credentialID)}/activate`, {
      ...opts,
      method: "POST",
    })
  }

  async credentialRemove(credentialID: string, opts: RequestOptions = {}): Promise<void> {
    await this.request<unknown>(`/api/credential/${encodeURIComponent(credentialID)}`, {
      ...opts,
      method: "DELETE",
    })
  }

  /* -------------------------------- sessions -------------------------------- */

  /**
   * A project's all-time usage: session count, tokens and total spend.
   *
   * `from`/`to` bound the range in epoch milliseconds; leaving them out asks for
   * everything since the first recorded message, which is what the sidebar's
   * cost badge means by a project's total. `tools: "none"` keeps the report to
   * the figures that are wanted, since the default includes per-tool detail.
   */
  async sessionStats(
    opts: RequestOptions & {
      project?: ProjectID
      from?: number
      to?: number
      tools?: "none" | "summary" | "detail"
    } = {},
  ): Promise<SessionStatsInfo | null> {
    const { project, from, to, tools, ...rest } = opts
    const res = await this.request<DataEnvelope<SessionStatsInfo>>("/api/experimental/session/stats", {
      ...rest,
      query: { project, from, to, tools, ...rest.query },
    })
    return res?.data ?? null
  }

  async listSessions(
    opts: RequestOptions & {
      limit?: number
      search?: string
      cursor?: string
      /**
       * `"null"` asks for root conversations only; an id asks for that
       * conversation's children. Omitted lists both.
       */
      parentID?: string
    } = {},
  ): Promise<ListEnvelope<SessionInfo>> {
    const { limit, search, cursor, parentID, directory, ...rest } = opts
    // `/api/session` is the one endpoint scoped by a flat `directory` query
    // parameter rather than the `location[directory]` deep object, so it is put
    // into `query` here instead of riding `opts.directory`.
    return this.request<ListEnvelope<SessionInfo>>("/api/session", {
      ...rest,
      query: { limit, search, cursor, parentID, directory, ...rest.query },
    })
  }

  async getSession(sessionID: string, opts: RequestOptions = {}): Promise<SessionInfo | null> {
    const res = await this.request<DataEnvelope<SessionInfo>>(`/api/session/${sessionID}`, opts)
    return res?.data ?? null
  }

  async createSession(
    body: { title?: string; agent?: string; model?: ModelRef; parentID?: string; location?: { directory: string } } = {},
    opts: RequestOptions = {},
  ): Promise<SessionInfo | null> {
    const res = await this.request<DataEnvelope<SessionInfo>>("/api/session", {
      ...opts,
      method: "POST",
      body,
    })
    return res?.data ?? null
  }

  async updateSession(
    sessionID: string,
    body: { title?: string },
    opts: RequestOptions = {},
  ): Promise<SessionInfo | null> {
    const res = await this.request<DataEnvelope<SessionInfo>>(`/api/session/${sessionID}`, {
      ...opts,
      method: "PATCH",
      body,
    })
    return res?.data ?? null
  }

  deleteSession(sessionID: string, opts: RequestOptions = {}) {
    return this.request<void>(`/api/session/${sessionID}`, { ...opts, method: "DELETE" })
  }

  async messages(
    sessionID: string,
    opts: RequestOptions & { limit?: number; order?: "asc" | "desc" } = {},
  ): Promise<SessionMessage[]> {
    const { limit, order, ...rest } = opts
    const res = await this.request<ListEnvelope<SessionMessage>>(`/api/session/${sessionID}/message`, {
      ...rest,
      query: { limit, order: order ?? "asc", ...rest.query },
    })
    return res?.data ?? []
  }

  /**
   * The newest page of the conversation, oldest first.
   *
   * The endpoint pages from the *oldest* message unless told otherwise, so a
   * conversation longer than one page needs `desc` to see how it ends — and to
   * know which message is the newest. The page is reversed here so callers keep
   * reading it in conversation order. Walking further back is the cursor's job;
   * the server rejects a cursor combined with `order`.
   */
  async recentMessages(
    sessionID: string,
    opts: RequestOptions & { limit?: number } = {},
  ): Promise<SessionMessage[]> {
    const { limit, ...rest } = opts
    const res = await this.request<ListEnvelope<SessionMessage>>(`/api/session/${sessionID}/message`, {
      ...rest,
      query: { order: "desc", limit, ...rest.query },
    })
    return (res?.data ?? []).slice().reverse()
  }

  /**
   * Every message in the conversation, oldest first.
   *
   * One page is not the conversation: the endpoint returns a page and a cursor
   * for the next one. With `order: "asc"` the pages arrive oldest first and
   * `cursor.next` continues forward — it walks in whichever direction the first
   * page was ordered — so following it to the end collects the whole session.
   * A cursor carries its own direction, so only the first request states one.
   *
   * The pages are asked for at the largest size the endpoint takes, because
   * they are followed one after another: at the default of fifty, a long
   * conversation is a dozen round trips that must all land before the thread can
   * be drawn, and a request that size is a whole frame on a slow disk anyway.
   *
   * `maxPages` is a guard against a cursor that never terminates, not a limit on
   * the conversation: at `MESSAGE_PAGE_MAX` it is tens of thousands of messages.
   */
  async allMessages(
    sessionID: string,
    opts: RequestOptions & { limit?: number; maxPages?: number } = {},
  ): Promise<SessionMessage[]> {
    const { limit = MESSAGE_PAGE_MAX, maxPages = 200, ...rest } = opts
    const messages: SessionMessage[] = []
    let cursor: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const res = await this.request<ListEnvelope<SessionMessage>>(`/api/session/${sessionID}/message`, {
        ...rest,
        // The cursor carries the direction but not the size: a page asked for by
        // cursor alone comes back at the server's default fifty, whatever the
        // first page was asked for.
        query: cursor ? { cursor, limit, ...rest.query } : { order: "asc", limit, ...rest.query },
      })
      const items = res?.data ?? []
      messages.push(...items)
      const next = res?.cursor?.next
      if (!next || items.length === 0) break
      cursor = next
    }
    return messages
  }

  /** The conversation as the model sees it (system + user + assistant turns). */
  async context(sessionID: string, opts: RequestOptions = {}): Promise<SessionMessage[]> {
    const res = await this.request<DataEnvelope<SessionMessage[]>>(`/api/session/${sessionID}/context`, opts)
    return res?.data ?? []
  }

  /**
   * Queue a prompt. The server answers with the user message it created, which
   * is the same record that later appears in the conversation — so the caller
   * can show it immediately under its real id rather than a placeholder.
   */
  prompt(sessionID: string, input: PromptInput, opts: RequestOptions = {}) {
    return this.request<DataEnvelope<{ id?: string }>>(`/api/session/${sessionID}/prompt`, {
      ...opts,
      method: "POST",
      body: input,
    })
  }

  interrupt(sessionID: string, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/interrupt`, { ...opts, method: "POST" })
  }

  /**
   * Mark the idle transition a viewer has observed as seen.
   *
   * The body carries the `idle` stamp the viewer saw; the server keeps it as
   * `time.viewed`, and `viewed >= idle` is what says "this finish is old news".
   * That is the one piece of the dots that travels between clients — the studio
   * and the panel both post it and both read it.
   */
  viewSession(sessionID: string, idle: number, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/view`, { ...opts, method: "POST", body: { idle } })
  }

  setModel(sessionID: string, model: ModelRef, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/model`, { ...opts, method: "POST", body: { model } })
  }

  setAgent(sessionID: string, agent: string, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/agent`, { ...opts, method: "POST", body: { agent } })
  }

  /**
   * Run a slash command the server knows.
   *
   * What the command expands into is the server's business: this hands over the
   * name and the argument text, which the template's `$ARGUMENTS` and its
   * positional placeholders pick up.
   */
  runCommand(
    sessionID: string,
    input: { name: string; text: string; files?: PromptInput["files"]; delivery?: "steer" | "queue" },
    opts: RequestOptions = {},
  ) {
    return this.request<unknown>(`/api/session/${sessionID}/command`, { ...opts, method: "POST", body: input })
  }

  /** Compact the conversation, as the TUI's `/compact` does. */
  compact(sessionID: string, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/compact`, { ...opts, method: "POST" })
  }

  /* ------------------------- permissions and forms -------------------------- */

  async listPermissions(opts: RequestOptions = {}): Promise<PermissionRequest[]> {
    const res = await this.request<DataEnvelope<PermissionRequest[]>>("/api/permission/request", opts)
    return res?.data ?? []
  }

  async sessionPermissions(sessionID: string, opts: RequestOptions = {}): Promise<PermissionRequest[]> {
    const res = await this.request<DataEnvelope<PermissionRequest[]>>(`/api/session/${sessionID}/permission`, opts)
    return res?.data ?? []
  }

  /**
   * The sessions the server currently has a turn running for, keyed by session id.
   *
   * This is the only authoritative answer to "is it working right now?": the
   * session record's `outcome` and `time.idle` are sticky and describe the last
   * turn that *ended*.
   */
  async activeSessions(opts: RequestOptions = {}): Promise<Record<string, { type: string }>> {
    const res = await this.request<DataEnvelope<Record<string, { type: string }>>>("/api/session/active", opts)
    return res?.data ?? {}
  }

  replyPermission(sessionID: string, requestID: string, reply: PermissionReply, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/permission/${requestID}/reply`, {
      ...opts,
      method: "POST",
      // The field is `decision`. `reply` — which v1 used — is rejected outright:
      // `400 Missing key at ["decision"], kind: Payload`.
      body: { decision: reply },
    })
  }

  async listForms(opts: RequestOptions = {}): Promise<FormInfo[]> {
    const res = await this.request<DataEnvelope<FormInfo[]>>("/api/form", opts)
    return res?.data ?? []
  }

  async sessionForms(sessionID: string, opts: RequestOptions = {}): Promise<FormDetail[]> {
    const res = await this.request<DataEnvelope<FormDetail[]>>(`/api/session/${sessionID}/form`, opts)
    return res?.data ?? []
  }

  replyForm(sessionID: string, formID: string, answer: Record<string, unknown>, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/form/${formID}/reply`, {
      ...opts,
      method: "POST",
      body: { answer },
    })
  }

  /** Withdraw a question so its tool call returns instead of waiting forever. */
  cancelForm(sessionID: string, formID: string, opts: RequestOptions = {}) {
    return this.request<unknown>(`/api/session/${sessionID}/form/${formID}`, {
      ...opts,
      method: "DELETE",
    })
  }

  /* --------------------------------- streams -------------------------------- */

  /**
   * Read the global server-sent event stream (`GET /api/event`).
   *
   * Uses `fetch` rather than `EventSource` so Basic auth headers can be sent.
   * Each `data:` line carries the JSON event (`{ id, type, data, ... }`); the
   * server also emits bare `: heartbeat` comments. Resolves when the stream ends.
   */
  subscribe(onEvent: (event: ServerEvent) => void, opts: { signal?: AbortSignal; onOpen?: () => void } = {}): Promise<void> {
    return this.stream("/api/event", {}, onEvent, opts)
  }

  private async stream(
    path: string,
    query: Record<string, string | undefined>,
    onData: (data: ServerEvent) => void,
    opts: { signal?: AbortSignal; onOpen?: () => void } = {},
  ): Promise<void> {
    const res = await fetch(this.url(path, { query }), {
      headers: this.headers({ Accept: "text/event-stream" }),
      signal: opts.signal,
    })
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => "")
      throw new ServerError(res.status, res.statusText, body)
    }
    opts.onOpen?.()
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index: number
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        // A frame may span several `data:` lines; join them, ignoring the
        // `event:`/`id:`/`: comment` lines the server also sends.
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
        if (!data) continue
        try {
          const event = JSON.parse(data) as ServerEvent
          if (event?.type) onData(event)
        } catch {
          /* ignore malformed frame */
        }
      }
    }
  }
}

export type { SessionID }
