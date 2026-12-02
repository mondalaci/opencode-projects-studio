import { ref } from "vue"
import type { ServerClient } from "@/api/client"
import type { ServerEvent } from "@/api/types"
import { useChat } from "./chat"
import { useProjects } from "./projects"
import { useRecentChats } from "./recentChats"
import { useServer } from "./server"
import { useSessions } from "./sessions"

const live = ref(false)
const connecting = ref(false)
const lastEventAt = ref<number | null>(null)

const chat = useChat()
const sessions = useSessions()
const projects = useProjects()
const recentChats = useRecentChats()
const server = useServer()

/**
 * The v2 server exposes a single global event stream (`GET /api/event`) carrying
 * every project's events, each tagged with its `location`. A BroadcastChannel
 * elects one leader per server to hold that stream and fan the events out to the
 * other tabs, so a handful of open tabs does not exhaust the per-origin
 * connection pool with one stream each.
 */
const CHANNEL_NAME = "opencode-projects-studio.events.v2"
const PING_MS = 2000
const LEADER_TIMEOUT_MS = PING_MS * 3
const ELECT_GRACE_MS = 400

/**
 * How long the open conversation may stay silent while a turn is in flight before
 * it is asked about, and how often that is checked.
 *
 * The server sends events only when something changes, so a stream that died
 * without closing its socket looks exactly like a quiet one: `onOpen` resyncs
 * when a connection is established, but nothing notices that an established
 * connection stopped delivering. The same silence means something different for
 * the conversation and for the connection, though — a turn can think for minutes
 * — so this is the quiet stretch after which the conversation is re-read, and
 * only a stream that has delivered nothing at all is replaced.
 */
const STREAM_QUIET_MS = 15_000
const LIVENESS_MS = 5_000

/**
 * How often an idle view asks the server whether a turn is running anyway.
 *
 * Slow on purpose: the stream announces every turn in the normal case, so this
 * only ever repairs a start frame lost in a reconnect. One request per interval,
 * and only while no turn is believed to be running.
 */
const ADOPT_MS = 10_000

const supported = typeof BroadcastChannel !== "undefined"
const tabID = Math.random().toString(36).slice(2)
const seen = new Set<string>()

type Msg =
  | { t: "event"; key: string; event: ServerEvent }
  | { t: "ping"; key: string; id: string }
  | { t: "hello"; key: string; id: string }
  | { t: "resync"; key: string }
  | { t: "vacate"; key: string; id: string }

let channel: BroadcastChannel | null = null
let listenerAttached = false
let unloadHooked = false
let focusHooked = false
let activeClient: ServerClient | null = null
let activeKey = ""
/**
 * Adopt a conversation that the server moved to another project.
 *
 * Registered by the app because following the move means switching everything
 * scoped to the project, which is more than this store may do on its own.
 */
let sessionMovedHandler: ((sessionID: string, directory: string) => void) | null = null
let role: "idle" | "leader" | "follower" = "idle"
let controller: AbortController | null = null
let pingTimer: ReturnType<typeof setInterval> | null = null
let watchdog: ReturnType<typeof setInterval> | null = null
let electTimer: ReturnType<typeof setTimeout> | null = null
let lastPingAt = 0
let reconcileTimer: ReturnType<typeof setTimeout> | null = null
/** Debounced re-read of the open project's all-time spend, after a turn ends. */
let costTimer: ReturnType<typeof setTimeout> | null = null
let livenessTimer: ReturnType<typeof setInterval> | null = null
/** Consecutive liveness checks that found a turn running and the stream silent. */
let quietTicks = 0
/**
 * When the open conversation was last heard from.
 *
 * The stream carries every project's events, so the moment *it* last delivered
 * anything says nothing about the conversation on screen: another session
 * streaming keeps the connection looking healthy while this one's terminal event
 * was lost, and the turn then stays "running" — no caret, a stop button that
 * outlives the work — for as long as the other session keeps talking.
 */
let openEventAt = 0
/** When the idle view last asked the server whether a turn is running anyway. */
let adoptCheckAt = 0

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

function keyFor(client: ServerClient) {
  return client.origin
}

function post(msg: Msg) {
  channel?.postMessage(msg)
}

function apply(event: ServerEvent) {
  if (!event?.type) return
  if (event.id) {
    if (seen.has(event.id)) return
    seen.add(event.id)
    if (seen.size > 4000) {
      const keep = [...seen].slice(-2000)
      seen.clear()
      for (const id of keep) seen.add(id)
    }
  }
  lastEventAt.value = Date.now()
  const data = event.data
  // The conversation's own clock, for the liveness check below. Only an event
  // that names the session on screen is evidence that *it* is still reporting.
  if (data?.sessionID && data.sessionID === chat.currentSessionID.value) openEventAt = Date.now()
  // Resolve the old directory before the stores re-home the session: a move
  // changes both project rows, and the old one is only visible in the caches.
  const moved = event.type === "session.moved" ? movedSession(event) : null
  sessions.applyEvent(event.type, data)
  projects.applyEvent(event.type, data, event.location?.directory)
  recentChats.applyEvent(event.type, data, event.location?.directory, activeClient)
  chat.applyEvent(event.type, data)
  if (moved) afterSessionMoved(moved)

  // A turn ending is the point the server has persisted the final messages, so
  // re-read them: streaming is best-effort and the persisted copy is canonical.
  // An interrupted turn ends with `session.execution.interrupted`, not idle, so
  // it needs listing here or the last message keeps its streaming caret.
  if (
    activeClient &&
    (event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted" ||
      event.type === "session.idle")
  ) {
    scheduleReconcile()
    // A turn that ended in the open project changed its total spend, which the
    // header's cost badge reports.
    const endedIn = event.location?.directory
    if (!endedIn || endedIn === server.directory.value) scheduleCostRefresh()
  }
}

interface SessionMove {
  sessionID: string
  /** The directory the session was listed under before it moved. */
  from?: string
  /** The directory the payload says it now lives in. */
  to: string
}

/** Read a `session.moved` frame into the two directories it touches. */
function movedSession(event: ServerEvent): SessionMove | null {
  const data = event.data
  const sessionID = data?.sessionID as string | undefined
  const location = data?.location as { directory?: string } | undefined
  // The payload's location is the new one; the frame's own location can still
  // name the old directory for routing, so it is only the fallback.
  const to = location?.directory ?? event.location?.directory
  if (!sessionID || !to) return null
  const from =
    sessions.sessions.value.find((session) => session.id === sessionID)?.location?.directory ??
    projects.findSession(sessionID)?.location?.directory ??
    recentChats.find(sessionID)?.location?.directory
  return { sessionID, from, to }
}

function afterSessionMoved(move: SessionMove) {
  const client = activeClient
  if (!client) return
  // Both project rows change: the old one loses its newest conversation, the
  // new one may gain it. One bounded request each is cheaper and more honest
  // than patching cached rows by hand.
  if (move.from && move.from !== move.to) void projects.refreshOne(client, move.from)
  void projects.refreshOne(client, move.to)
  // The open conversation follows its project, so the header, the project list
  // and the source-control panel do not stay pointed at the old directory. That
  // path reads the new project's list itself; loading the old one here as well
  // would race it.
  if (sessions.currentID.value === move.sessionID) {
    sessionMovedHandler?.(move.sessionID, move.to)
    return
  }
  // A conversation that left or joined the open project changes its list.
  const open = server.directory.value
  if (open && (move.from === open || move.to === open)) void sessions.load(client, open).catch(() => {})
}

/** Debounced reconcile, so a burst of end events refetches once. */
function scheduleReconcile() {
  if (reconcileTimer) clearTimeout(reconcileTimer)
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null
    if (activeClient) void chat.reconcile(activeClient)
  }, 400)
}

/**
 * Re-read the open project's total spend shortly after a turn ends.
 *
 * The header's badge is the project's all-time cost, which the end of a turn
 * moves; debouncing keeps the several end events a turn can emit — and the idle
 * that follows them — to one stats request.
 */
function scheduleCostRefresh() {
  if (costTimer) clearTimeout(costTimer)
  costTimer = setTimeout(() => {
    costTimer = null
    const client = activeClient
    const directory = server.directory.value
    if (client && directory) void projects.refreshCost(client, directory)
  }, 400)
}

/**
 * Repair state that a silent stream can no longer report.
 *
 * While a turn is believed to be running, prolonged silence from the stream is a
 * fault rather than a lull. Re-read first — the session record is authoritative
 * and ends the turn if it finished while nobody was listening — and if the
 * stream is still silent on the next pass, replace it, because every later turn
 * would be missed the same way.
 *
 * The mirror image is a turn that started while nobody was listening: the view
 * sits idle and no event is coming to say otherwise. That one is asked about on
 * its own slow clock, a single request per interval.
 */
function checkLiveness() {
  const client = activeClient
  if (!client) return
  const now = Date.now()
  // Nothing running here, so there is no silence to interpret — but the server
  // may still have a turn for this conversation that this view never saw start.
  if (!chat.isBusy.value) {
    quietTicks = 0
    if (now - adoptCheckAt >= ADOPT_MS) {
      adoptCheckAt = now
      void chat.adopt(client)
    }
    return
  }
  // A turn parked on a question or a permission prompt is silent by design:
  // nothing streams while the reader decides, and the run can wait there for as
  // long as they take. Reading that silence as a dead stream reopened it every
  // few seconds, and every reopen re-read the conversation underneath them.
  if (chat.awaitingUser.value) {
    quietTicks = 0
    return
  }
  if (now - openEventAt < STREAM_QUIET_MS) {
    quietTicks = 0
    return
  }
  quietTicks += 1
  // The read is the conversation's own state, so it also settles this clock: a
  // turn that is thinking for minutes is asked about once per quiet stretch, not
  // once per check.
  openEventAt = now
  void chat.reconcile(client)
  if (quietTicks >= 2) {
    quietTicks = 0
    // Silence from one conversation is not a broken connection — a turn can wait
    // on the model for minutes without a word. The stream itself is replaced only
    // when it has delivered nothing at all, another session's events included.
    if (role === "leader" && now - (lastEventAt.value ?? 0) >= STREAM_QUIET_MS) openStream()
  }
}

async function resync(client: ServerClient) {
  // Reload against the project on screen: an unscoped list is the *default*
  // project's conversations, which would drop the open one from `sessions` and
  // blank the header (title, date, cost) until the next project switch.
  const directory = server.directory.value
  try {
    await sessions.load(client, directory)
  } catch {
    /* ignore */
  }
  // The all-projects list missed whatever arrived while the stream was down, so
  // it is re-read as well — one bounded request, not one per project.
  void recentChats.load(client)
  await chat.reconcile(client, directory)
  // A turn that ran while the stream was down moved the open project's total.
  if (directory) void projects.refreshCost(client, directory)
  // That read is the conversation's state as of now, so the liveness check starts
  // its quiet stretch from here rather than from the event that came before it.
  openEventAt = Date.now()
}

/** SSE handler for the leader: apply locally, then fan out to followers. */
function onStreamEvent(event: ServerEvent) {
  apply(event)
  post({ t: "event", key: activeKey, event })
  // A turn that ended with only reasoning has no answer to show. Only the
  // leader asks for it again, so the tabs sharing the stream do not each send
  // the same prompt. A stopped or failed turn is left alone: the reader asked
  // for it to end, or it has its own error to show.
  if (event.type === "session.execution.succeeded" || event.type === "session.idle") {
    const outcome =
      event.type === "session.idle"
        ? ((event.data?.outcome as string | undefined) ?? "succeeded")
        : "succeeded"
    const client = activeClient
    const sessionID = event.data?.sessionID as string | undefined
    if (outcome === "succeeded" && client && sessionID) {
      void chat.continueReasoningOnly(client, sessionID, server.directory.value)
    }
  }
}

function openStream() {
  const client = activeClient
  if (!client) return
  controller?.abort()
  controller = new AbortController()
  const signal = controller.signal
  connecting.value = true

  void (async () => {
    let first = true
    while (!signal.aborted) {
      try {
        await client.subscribe(onStreamEvent, {
          signal,
          onOpen: () => {
            live.value = true
            connecting.value = false
            void resync(client)
            post({ t: "resync", key: activeKey })
          },
        })
      } catch {
        /* connection dropped */
      }
      live.value = false
      if (signal.aborted) break
      if (!first) connecting.value = true
      first = false
      await sleep(1000, signal)
    }
  })()
}

function closeStream() {
  controller?.abort()
  controller = null
}

function startPings() {
  stopPings()
  post({ t: "ping", key: activeKey, id: tabID })
  pingTimer = setInterval(() => post({ t: "ping", key: activeKey, id: tabID }), PING_MS)
}

function stopPings() {
  if (pingTimer) clearInterval(pingTimer)
  pingTimer = null
}

function becomeLeader() {
  role = "leader"
  closeStream()
  openStream()
  startPings()
}

function becomeFollower() {
  role = "follower"
  stopPings()
  closeStream()
}

function elect() {
  if (!supported) {
    becomeLeader()
    return
  }
  role = "follower"
  connecting.value = true
  lastPingAt = 0
  post({ t: "hello", key: activeKey, id: tabID })
  if (electTimer) clearTimeout(electTimer)
  electTimer = setTimeout(
    () => {
      electTimer = null
      if (role === "follower" && lastPingAt === 0) becomeLeader()
    },
    ELECT_GRACE_MS + Math.random() * ELECT_GRACE_MS,
  )
}

function onMessage(event: MessageEvent<Msg>) {
  const msg = event.data
  if (!msg || msg.key !== activeKey) return
  if ("id" in msg && msg.id === tabID) return

  switch (msg.t) {
    case "event":
      apply(msg.event)
      break
    case "ping":
      if (role === "leader") {
        if (msg.id < tabID) becomeFollower()
        break
      }
      lastPingAt = Date.now()
      live.value = true
      connecting.value = false
      break
    case "hello":
      if (role === "leader") post({ t: "ping", key: activeKey, id: tabID })
      break
    case "resync":
      if (role === "follower" && activeClient) void resync(activeClient)
      break
    case "vacate":
      if (role === "follower") {
        lastPingAt = 0
        elect()
      }
      break
  }
}

function stop() {
  if (role === "leader" && supported) post({ t: "vacate", key: activeKey, id: tabID })
  if (electTimer) {
    clearTimeout(electTimer)
    electTimer = null
  }
  if (reconcileTimer) {
    clearTimeout(reconcileTimer)
    reconcileTimer = null
  }
  if (costTimer) {
    clearTimeout(costTimer)
    costTimer = null
  }
  stopPings()
  if (watchdog) {
    clearInterval(watchdog)
    watchdog = null
  }
  if (livenessTimer) {
    clearInterval(livenessTimer)
    livenessTimer = null
  }
  quietTicks = 0
  openEventAt = 0
  adoptCheckAt = 0
  closeStream()
  role = "idle"
  lastPingAt = 0
  live.value = false
  connecting.value = false
  sessionMovedHandler = null
  seen.clear()
}

export function useLive() {
  function start(
    client: ServerClient,
    hooks: { onSessionMoved?: (sessionID: string, directory: string) => void } = {},
  ) {
    stop()
    activeClient = client
    activeKey = keyFor(client)
    sessionMovedHandler = hooks.onSessionMoved ?? null
    // Nothing has been heard from any conversation yet: the first quiet stretch
    // of a turn starts now, so a lost event on a session adopted mid-turn is
    // repaired once rather than never.
    openEventAt = Date.now()

    if (!supported) {
      becomeLeader()
      return
    }

    if (!channel) channel = new BroadcastChannel(CHANNEL_NAME)
    if (!listenerAttached) {
      channel.onmessage = onMessage
      listenerAttached = true
    }
    if (!unloadHooked && typeof window !== "undefined") {
      window.addEventListener("beforeunload", () => {
        if (role === "leader") post({ t: "vacate", key: activeKey, id: tabID })
      })
      unloadHooked = true
    }
    if (!focusHooked && typeof window !== "undefined") {
      // Events are not replayed, so a window that was hidden or unfocused may
      // have missed a whole turn — re-read once when it comes back.
      //
      // The conversation only: the project's total is not re-read here. That
      // report is a walk of the project's whole history, and the server answers
      // nothing else while it runs, so asking on every return to the window put
      // half a second of silence in front of whatever the reader did next —
      // which is usually opening a conversation. A total that ends a turn late
      // is a fair price; the badge catches up on the next end, or on the next
      // time the project is opened.
      window.addEventListener("focus", () => {
        if (activeClient) void chat.reconcile(activeClient)
      })
      focusHooked = true
    }

    watchdog = setInterval(() => {
      if (role === "follower" && lastPingAt > 0 && Date.now() - lastPingAt > LEADER_TIMEOUT_MS) elect()
    }, PING_MS)
    livenessTimer = setInterval(checkLiveness, LIVENESS_MS)

    elect()
  }

  return { live, connecting, lastEventAt, start, stop }
}
