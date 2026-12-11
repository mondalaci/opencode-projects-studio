import { computed, ref } from "vue"
import type { ServerClient } from "@/api/client"
import type { ModelRef, SessionInfo } from "@/api/types"
import { useServer } from "./server"

/** How many of a project's own conversations the sidebar lists, newest first. */
const DEFAULT_LIMIT = 50

/**
 * How deep the list is read to find the sessions of those conversations.
 *
 * The endpoint returns root conversations and their subagents in one
 * newest-first stream, and the list has to land on the same 50 rows it always
 * did. Reading a deeper page is what brings a recent parent's subagent sessions
 * along with it without a request per parent; anything past this many rows
 * belongs to a turn old enough that its parent is not on the list either. The
 * server caps a page at 150, which is what this asks for.
 */
const TREE_PAGE_SIZE = 150

/**
 * Turn boundaries, from which the conversation has had activity worth leading its
 * project's list with. A turn announces both ends, and one still running is the
 * freshest row, not something to move only once it is over.
 */
const ACTIVITY_EVENTS = new Set([
  "session.execution.started",
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

const sessions = ref<SessionInfo[]>([])
const currentID = ref<string | null>(null)
const loading = ref(false)

function upsert(session: SessionInfo) {
  const index = sessions.value.findIndex((item) => item.id === session.id)
  if (index === -1) {
    sessions.value = [session, ...sessions.value]
  } else {
    const next = sessions.value.slice()
    next[index] = { ...next[index], ...session }
    sessions.value = next
  }
}

/**
 * The rows of a project's loaded list, subagent sessions included.
 *
 * The endpoint returns root conversations and their subagents in one stream, so
 * the list is cut down to the project's own newest `limit` conversations and the
 * sessions that hang under them. A subagent of a conversation that fell off the
 * end is left out: its parent is not drawn, so it has nowhere to sit.
 *
 * The conversation on screen is the one exception. It may be a subagent whose
 * parent has aged out of the page — a link or the panel can open it — and it
 * still needs its row, or the next re-read would blank the header while the
 * reader is looking at it. The tree keeps such a row at the top level.
 */
function withTree(rows: SessionInfo[], limit: number): SessionInfo[] {
  const byId = new Map(rows.map((session) => [session.id, session]))
  const roots = new Set(
    rows
      .filter((session) => !session.parentID)
      .slice(0, limit)
      .map((session) => session.id),
  )
  /** Whether a row hangs under one of the listed roots, through any depth. */
  function underListedRoot(session: SessionInfo): boolean {
    const seen = new Set<string>()
    let parentID = session.parentID
    while (parentID && !seen.has(parentID)) {
      if (roots.has(parentID)) return true
      seen.add(parentID)
      parentID = byId.get(parentID)?.parentID
    }
    return false
  }

  const kept = rows.filter((session) => roots.has(session.id) || underListedRoot(session))
  const openID = currentID.value
  if (openID && !kept.some((session) => session.id === openID)) {
    const open = sessions.value.find((session) => session.id === openID)
    if (open) kept.push(open)
  }
  return kept
}

export function useSessions() {
  const server = useServer()
  const current = computed(() => sessions.value.find((item) => item.id === currentID.value) ?? null)

  const sorted = computed(() =>
    [...sessions.value].sort((a, b) => (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0)),
  )

  async function load(client: ServerClient, directory?: string, limit = DEFAULT_LIMIT) {
    loading.value = true
    try {
      const res = await client.listSessions({ directory, limit: Math.max(limit, TREE_PAGE_SIZE) })
      sessions.value = withTree(res.data, limit)
    } finally {
      loading.value = false
    }
  }

  /** Query conversations without mutating the sidebar (used by the search page). */
  async function query(
    client: ServerClient,
    opts: { directory?: string; search?: string; limit?: number } = {},
  ) {
    const res = await client.listSessions({
      directory: opts.directory,
      limit: opts.limit ?? DEFAULT_LIMIT,
      search: opts.search,
    })
    return res.data.filter((session) => !session.parentID)
  }

  async function create(
    client: ServerClient,
    body: { title?: string; agent?: string; model?: ModelRef },
    directory?: string,
  ) {
    // v2 scopes creation through the body's `location`, not the query parameter.
    const session = await client.createSession({ ...body, location: directory ? { directory } : undefined }, { directory })
    if (!session) throw new Error("Session was not created")
    upsert(session)
    currentID.value = session.id
    return session
  }

  /** Drop a deleted conversation from the active list, and its sessions. */
  function forget(sessionID: string) {
    sessions.value = sessions.value.filter(
      (item) => item.id !== sessionID && item.parentID !== sessionID,
    )
    if (currentID.value === sessionID) currentID.value = null
  }

  async function rename(client: ServerClient, sessionID: string, title: string, directory?: string) {
    const session = await client.updateSession(sessionID, { title }, { directory })
    if (session) upsert(session)
    return session
  }

  /**
   * Apply a v2 session event. `session.created`/`session.updated` carry only a
   * partial session (id, title, location, projectID), so the existing row is
   * merged rather than replaced; a full row arrives from the list/get endpoints.
   * `session.renamed` is the event an auto-generated title arrives on, so the
   * open conversation's header picks it up without a `getSession` refetch.
   */
  function applyEvent(type: string, data: Record<string, unknown> | undefined) {
    if (!data) return
    if (type === "session.created" || type === "session.updated" || type === "session.renamed") {
      const id = data.sessionID as string | undefined
      if (!id) return
      const existing = sessions.value.find((item) => item.id === id)
      const directory = (data.location as { directory?: string } | undefined)?.directory
      // `session.renamed` is how an auto-generated title arrives; it carries only
      // the id and the title, so nothing is seeded from it here.
      const title = (data.title as string) ?? undefined
      if (existing) {
        if (title && title !== existing.title) upsert({ ...existing, title })
      } else if (type !== "session.renamed") {
        // This list is the open project's conversations, and the stream is
        // server-wide: a conversation started in another project (a handoff in
        // the background, the TUI) is not a row here. The all-projects list has
        // its own, and the open project's list is re-read when it is opened.
        if (directory && server.directory.value && directory !== server.directory.value) return
        // A subagent's session is a row only when its parent is one: the tree
        // draws it under that row, and one whose parent has fallen off the
        // loaded page would have nowhere to sit.
        const parentID = data.parentID as string | undefined
        if (parentID && !sessions.value.some((item) => item.id === parentID)) return
        // A brand-new conversation: seed a minimal row; the list/get fills it in.
        sessions.value = [
          {
            id,
            parentID,
            projectID: data.projectID as string | undefined,
            title: data.title as string | undefined,
            agent: data.agent as string | undefined,
            location: { directory: directory ?? "" },
            time: { created: Date.now(), updated: Date.now() },
          },
          ...sessions.value,
        ]
      }
    } else if (type === "session.moved") {
      // `session.moved` re-homes an open conversation: the same row stays on
      // screen but names the project it now belongs to. The list it belongs in
      // is reloaded by the caller, because it may have left or joined this
      // project entirely.
      const id = data.sessionID as string | undefined
      const location = data.location as { directory?: string } | undefined
      if (!id || !location?.directory) return
      const index = sessions.value.findIndex((item) => item.id === id)
      if (index === -1) return
      const next = sessions.value.slice()
      next[index] = {
        ...next[index],
        location: { ...next[index].location, ...location },
        projectID: (data.projectID as SessionInfo["projectID"]) ?? next[index].projectID,
        subpath: data.subpath as string | undefined,
      }
      sessions.value = next
    } else if (type === "session.deleted") {
      const id = (data.sessionID as string) ?? (data.info as { id?: string } | undefined)?.id
      if (id) {
        // A parent takes its sessions with it, whether or not the server
        // announced each one.
        sessions.value = sessions.value.filter(
          (item) => item.id !== id && item.parentID !== id,
        )
        if (currentID.value === id) currentID.value = null
      }
    } else if (ACTIVITY_EVENTS.has(type)) {
      // A turn boundary is activity now, so the conversation leads its project's
      // list instead of keeping the stamp its loaded record was read with.
      const id = data.sessionID as string | undefined
      const index = id ? sessions.value.findIndex((item) => item.id === id) : -1
      if (id && index !== -1) {
        const now = Date.now()
        const next = sessions.value.slice()
        next[index] = { ...next[index], time: { ...next[index].time, updated: now } }
        sessions.value = next
      }
    }
  }

  function reset() {
    sessions.value = []
    currentID.value = null
  }

  return {
    sessions,
    sorted,
    current,
    currentID,
    loading,
    load,
    query,
    create,
    forget,
    rename,
    applyEvent,
    reset,
    upsert,
  }
}
