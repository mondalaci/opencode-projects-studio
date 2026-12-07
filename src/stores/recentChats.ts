import { computed, ref } from "vue"
import type { ServerClient } from "@/api/client"
import { isRootDirectory, sessionDirectory, type SessionInfo } from "@/api/types"
import { useHiddenProjects } from "./hiddenProjects"
import { usePrivateProjects } from "./privateProjects"

/**
 * The sidebar's all-projects conversation list.
 *
 * One request fills it: the session endpoint is newest first and goes unscoped
 * when no directory is given, so the whole list costs a single bounded page
 * rather than a pass over every project's history. Live events keep it current,
 * so switching projects or coming back to the window never re-reads it.
 */

/** How many conversations the list holds. Older ones stay reachable through search. */
export const RECENT_LIMIT = 50

/**
 * Turn boundaries, from which a conversation has had activity worth moving up
 * for. A turn is announced when it starts as well as when it ends, and a prompt
 * that is still running is the freshest thing in the list, not something to move
 * only once it is over.
 */
const ACTIVITY_EVENTS = new Set([
  "session.execution.started",
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

const chats = ref<SessionInfo[]>([])

/** When a conversation last changed, for the newest-first order. */
function updatedAt(session: { time?: SessionInfo["time"] }): number {
  return session.time?.updated ?? session.time?.created ?? 0
}

/**
 * The rows the list can show: root conversations of a real project, newest
 * first.
 *
 * A subagent is no one's chat, and a conversation in the root placeholder cannot
 * be opened — pointing the app at `/` is exactly what recreates opencode's
 * placeholder project — so neither belongs in a list whose rows are clicked.
 */
function listed(list: SessionInfo[]): SessionInfo[] {
  return list
    .filter((session) => {
      if (session.parentID) return false
      const directory = sessionDirectory(session)
      return Boolean(directory) && !isRootDirectory(directory)
    })
    .sort((a, b) => updatedAt(b) - updatedAt(a))
}

const loading = ref(false)

/**
 * Conversations whose record is being read, so a burst of events for one
 * conversation that is not listed yet costs one request.
 */
const resolving = new Set<string>()

/**
 * Which connection filled the list, so a lookup that finishes after a disconnect
 * cannot put a row into a list that has since been cleared.
 */
let generation = 0

/**
 * Give a listed conversation the moment its event arrived, which carries it to
 * the top.
 *
 * Returns false when the conversation has no row, which is how the caller learns
 * that the list has to be widened to hold it.
 */
function stamp(sessionID: string, at: number): boolean {
  if (!chats.value.some((item) => item.id === sessionID)) return false
  chats.value = listed(
    chats.value.map((item) =>
      item.id === sessionID ? { ...item, time: { ...item.time, updated: at } } : item,
    ),
  )
  return true
}

/**
 * Put a conversation the list does not hold at its top by reading its record.
 *
 * A reply to a conversation older than the window is the case this exists for:
 * the list holds the newest `RECENT_LIMIT`, so a conversation that aged out has
 * no row to move, and its stored stamp cannot place it — it predates every row
 * already listed. The event is what says it is active now, so the row it earns
 * carries the event's arrival rather than the record's own age.
 */
async function promote(
  client: ServerClient,
  sessionID: string,
  directory: string | undefined,
  at: number,
): Promise<void> {
  if (resolving.has(sessionID)) return
  resolving.add(sessionID)
  const epoch = generation
  try {
    const session = await client
      .getSession(sessionID, directory ? { directory } : {})
      .catch(() => null)
    // A disconnect (or another connection) cleared the list while the record was
    // in flight, so what came back belongs to a list that no longer exists.
    if (epoch !== generation || !session?.id || session.parentID) return
    // Another event already brought it in; that arrival is the fresher claim.
    if (chats.value.some((item) => item.id === sessionID)) return
    const home = sessionDirectory(session)
    if (!home || isRootDirectory(home)) return
    chats.value = listed([
      { ...session, time: { ...session.time, updated: at } },
      ...chats.value,
    ]).slice(0, RECENT_LIMIT)
  } finally {
    resolving.delete(sessionID)
  }
}

export function useRecentChats() {
  const hidden = useHiddenProjects()
  const privateProjects = usePrivateProjects()

  /**
   * The list the sidebar renders — hidden projects' conversations stay out, and
   * a private project's only shows while that project is the open one.
   */
  const visible = computed<SessionInfo[]>(() =>
    chats.value.filter(
      (session) =>
        !hidden.isHidden(sessionDirectory(session)) && privateProjects.visible(sessionDirectory(session)),
    ),
  )

  /**
   * Read the newest conversations of every project in one request.
   *
   * `parentID: "null"` asks the server for root conversations only, so the page
   * is not spent on subagents.
   */
  async function load(client: ServerClient, limit = RECENT_LIMIT) {
    loading.value = true
    try {
      const res = await client.listSessions({ limit, parentID: "null" })
      chats.value = listed(res.data)
    } catch {
      /* keep whatever is already listed; the next event or reconnect retries */
    } finally {
      loading.value = false
    }
  }

  /**
   * Fold a full record this client has in hand into the list — a created chat, a
   * rename, or one just opened.
   *
   * An unknown conversation is placed by its own timestamp and the oldest row
   * falls off the end, so the list stays the newest `RECENT_LIMIT` conversations
   * however it was reached.
   */
  function merge(session: SessionInfo | null | undefined) {
    if (!session?.id || session.parentID) return
    const index = chats.value.findIndex((item) => item.id === session.id)
    if (index === -1) {
      const directory = sessionDirectory(session)
      if (!directory || isRootDirectory(directory)) return
      chats.value = listed([...chats.value, session]).slice(0, RECENT_LIMIT)
      return
    }
    chats.value = chats.value.map((item, i) => (i === index ? { ...item, ...session } : item))
  }

  /** Drop a deleted conversation. */
  function forget(sessionID: string) {
    const next = chats.value.filter((item) => item.id !== sessionID)
    if (next.length !== chats.value.length) chats.value = next
  }

  /** A listed conversation, so a caller holding only its id can find its row. */
  function find(sessionID: string): SessionInfo | undefined {
    return chats.value.find((item) => item.id === sessionID)
  }

  /** Drop every conversation of a project that no longer exists. */
  function forgetProject(directory: string) {
    const next = chats.value.filter((item) => sessionDirectory(item) !== directory)
    if (next.length !== chats.value.length) chats.value = next
  }

  /**
   * Fold a live event into the list.
   *
   * A new conversation is by definition the newest, a rename only changes a
   * label, and a turn boundary is activity — which is what moves a conversation
   * back to the top while the reader is looking at the list, exactly as it would
   * read on the next load.
   *
   * `client` is what lets a conversation that has aged out of the window come
   * back: the move needs a row, and only a read of the record can supply one. A
   * conversation staying put when this client has no connection is the honest
   * outcome — there is nothing to read it from.
   */
  function applyEvent(
    type: string,
    data: Record<string, unknown> | undefined,
    directory?: string,
    client?: ServerClient | null,
  ) {
    if (!data) return
    const id = data.sessionID as string | undefined
    if (!id) return
    const dir = directory ?? (data.location as { directory?: string } | undefined)?.directory

    if (type === "session.created") {
      if (data.parentID || !dir || isRootDirectory(dir)) return
      const now = Date.now()
      const existing = chats.value.find((item) => item.id === id)
      const entry: SessionInfo = {
        ...existing,
        id,
        projectID: (data.projectID as SessionInfo["projectID"]) ?? existing?.projectID,
        title: (data.title as string | undefined) ?? existing?.title,
        location: existing?.location ?? { directory: dir },
        time: existing?.time ?? { created: now, updated: now },
      }
      chats.value = listed([entry, ...chats.value.filter((item) => item.id !== id)])
      return
    }

    if (type === "session.moved") {
      // The row keeps its place in the list but changes the project it names.
      // `data.location` is the new location; the frame's own directory can be
      // the old one, so the payload wins when both are present.
      const location = data.location as { directory?: string } | undefined
      const next = location?.directory ?? dir
      if (!next || isRootDirectory(next)) return
      if (!chats.value.some((item) => item.id === id)) return
      chats.value = listed(
        chats.value.map((item) =>
          item.id === id
            ? {
                ...item,
                location: { ...item.location, ...(location ?? {}), directory: next },
                projectID: (data.projectID as SessionInfo["projectID"]) ?? item.projectID,
                subpath: data.subpath as string | undefined,
              }
            : item,
        ),
      )
      return
    }

    if (type === "session.updated" || type === "session.renamed") {
      const title = data.title as string | undefined
      if (!title) return
      if (!chats.value.some((item) => item.id === id)) return
      chats.value = chats.value.map((item) => (item.id === id ? { ...item, title } : item))
      return
    }

    if (type === "session.deleted") {
      forget(id)
      return
    }

    if (ACTIVITY_EVENTS.has(type)) {
      const at = Date.now()
      // A listed conversation travels at once. One that had aged out has no row
      // to travel, so it is read and inserted where the event says it belongs.
      if (!stamp(id, at) && client) void promote(client, id, dir, at)
    }
  }

  function reset() {
    generation += 1
    chats.value = []
    loading.value = false
  }

  return { chats: visible, loading, load, merge, forget, forgetProject, find, applyEvent, reset }
}
