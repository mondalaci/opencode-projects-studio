import { computed, ref, watch } from "vue"
import { desktopBridge } from "@/api/desktop"
import { useSessionState } from "./sessionState"
import { useSessions } from "./sessions"
import { useWebChat, type WebChatEntry } from "./webchat"
import { playAttentionChime, playQuestionChime, prepareAudio, resetAudio } from "@/utils/chime"
import { QUESTION_REASON, shouldAnnounce, type ConversationState } from "@/utils/sessionState"

/**
 * Attention: the chime and the desktop notification.
 *
 * There is no badge and the tray carries no conversation state. The renderer
 * holds the session state, so it is
 * the one that can tell a conversation has started waiting for a human; when
 * that happens while the window is unfocused it plays a chime and asks the main
 * process for a native popup. Clicking the popup comes back as "focus this
 * conversation".
 *
 * The web chat app's conversations ride along: its tabs report to the main
 * process, which hands them here, and they share the same chime and notification
 * policy.
 */

const MUTE_KEY = "opencode-projects-studio.mute"

const bridge = desktopBridge()

function loadMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === "true"
  } catch {
    return false
  }
}

const muted = ref(loadMuted())

/**
 * What to call a web chat conversation's project. The report carries the
 * directory rather than a name, and studio names its own projects by the folder
 * they live in, so the folder is the name that keeps the two consistent.
 */
function projectName(conversation: WebChatEntry): string {
  const directory = conversation.project.replace(/\/+$/, "")
  if (!directory) return "OpenCode Chat"
  const folder = directory.split("/").filter(Boolean).pop()
  return folder || "OpenCode Chat"
}

/**
 * The reply wave's chime: the same incoming-message sound as any other finished
 * turn, and muted with the rest. The wave is only visible while its window is in
 * front; when the window is in the background the attention policy already
 * chimes for the unread finish, so the wave stays silent there to avoid sounding
 * twice.
 */
export function playReplyWaveChime() {
  if (muted.value) return
  if (typeof document !== "undefined" && (document.hidden || !document.hasFocus())) return
  playAttentionChime()
}

export function useAttention() {
  const state = useSessionState()
  const webchat = useWebChat()
  const sessions = useSessions()

  /** Conversations that did not need the user a moment ago. */
  let previousAttention = new Set<string>()
  /** The first pass only records the baseline; it does not announce it. */
  let seeded = false

  /**
   * Conversations that already carried an unread finish when this run began.
   *
   * The mark survived from a time nobody was watching, so it is old news: a
   * reload must not announce every one of them as the sidebar's rows arrive —
   * which sounds like a pile of conversations finishing while the user is in the
   * middle of something else. An id leaves the set when its mark is cleared, so
   * the next finish of that conversation is announced.
   */
  const oldFinishes = new Set(state.unread.value)

  /**
   * How long a fresh start waits before its baseline pass is final.
   *
   * The conversation lists arrive a moment after the window opens, and a
   * baseline taken before them is empty: every unread finish — and every
   * waiting question — that loads a heartbeat later then looked like news, so a
   * reload sounded like a pile of conversations finishing at once. Until the
   * window is over the policy records what it sees without announcing it.
   */
  const BASELINE_SETTLE_MS = 2500
  const startedAt = Date.now()

  /**
   * What the attention policy reacts to, flattened into one string to watch.
   * Watching the pieces separately would miss a change that leaves a count the
   * same while the conversation behind it is a different one.
   */
  const signature = computed(() =>
    [
      state.attentionRollup.value.state,
      state.attentionRollup.value.attention,
      webchat.state.value,
      webchat.counts.value.blocked,
      webchat.counts.value.done,
    ].join("\u0000"),
  )

  /** Whether the window is hidden or simply not the focused window. */
  function unfocused() {
    if (typeof document === "undefined") return false
    return document.hidden || !document.hasFocus()
  }

  /** A conversation that wants a human, from either app. */
  interface Attention {
    id: string
    title: string
    /** Who to name in the notification, and how to open it again. */
    source: string
    sessionID?: string
    url?: string
    state: ConversationState
    reason: string
    /** It is the conversation the studio itself is showing. */
    isCurrent: boolean
  }

  /**
   * The conversations that want a human, from studio's own projects and from the
   * web chat app's tabs — both apps' work ends up on one chime, so both are
   * announced by the same policy.
   *
   * Keyed by conversation id, which is server-wide: a conversation open in both
   * apps is one entry, and one chime, rather than two.
   */
  function attentionWanted(): Map<string, Attention> {
    const wanted = new Map<string, Attention>()
    for (const project of state.attentionRollup.value.projects) {
      for (const conversation of project.conversations) {
        // "Blocked" and "done but not opened" are the two states that want a
        // human; a conversation that is merely working does not.
        if (conversation.state !== "blocked" && conversation.state !== "done") continue
        wanted.set(conversation.id, {
          id: conversation.id,
          title: conversation.title,
          source: project.name,
          sessionID: conversation.id,
          state: conversation.state,
          reason: conversation.reason,
          isCurrent: conversation.id === sessions.currentID.value,
        })
      }
    }
    for (const conversation of webchat.conversations.value) {
      if (conversation.state !== "blocked" && conversation.state !== "done") continue
      if (wanted.has(conversation.id)) continue
      // The studio's own stream is the authority on whether that conversation is
      // still running: a tab that has just reloaded has no status yet, and its
      // unread set still holds a finish from before — taking its "done" for a
      // running turn is what made the chime sound in the middle of one.
      if (conversation.state === "done" && state.stateFor(conversation.id) === "working") continue
      wanted.set(conversation.id, {
        id: conversation.id,
        title: conversation.title,
        source: projectName(conversation),
        url: conversation.link ?? undefined,
        state: conversation.state,
        reason: conversation.reason,
        // Another app's tab: the studio is never showing it, so focus on this
        // window says nothing about whether anyone is watching that conversation.
        isCurrent: false,
      })
    }
    return wanted
  }

  /**
   * Announce the conversations that have just started wanting the user: only a
   * conversation that was not already waiting for one is worth interrupting for,
   * and the one on screen in a focused window is not an interruption at all.
   */
  function announce() {
    const wanted = attentionWanted()
    const away = unfocused()
    // A mark the user has dealt with no longer protects its conversation, and
    // neither does one that has since gone back to work: either way the next
    // finish of it is news, exactly as it would have been without history.
    for (const id of oldFinishes) {
      if (!state.unread.value.has(id) || state.stateFor(id) === "working") oldFinishes.delete(id)
    }
    for (const conversation of wanted.values()) {
      if (oldFinishes.has(conversation.id)) continue
      if (
        !shouldAnnounce({
          state: conversation.state,
          known: previousAttention.has(conversation.id),
          muted: muted.value,
          unfocused: away,
          isCurrent: conversation.isCurrent,
          seeded: seeded && Date.now() - startedAt >= BASELINE_SETTLE_MS,
        })
      ) {
        continue
      }
      // A question parks the turn on an answer, a permission on a grant, and a
      // finished turn on neither: the reason is what separates them, so the
      // three do not all arrive with the same sound.
      const question = conversation.reason === QUESTION_REASON
      if (question) playQuestionChime()
      else playAttentionChime()
      // A question sounds but does not pop: it is answered in the app, so the
      // desktop notification would interrupt more than it helps. The same goes
      // for any chime that sounds while the window has focus — the app is
      // already in front of the user, so a popup on top of it would only be in
      // the way.
      if (away && conversation.state === "blocked" && !question) {
        void bridge?.attention?.notify({
          title: `${conversation.source} needs you`,
          body: `${conversation.title} — ${conversation.reason}`,
          sessionID: conversation.sessionID,
          url: conversation.url,
        })
      }
    }
    previousAttention = new Set(wanted.keys())
    seeded = true
  }

  /**
   * Mute or unmute the chime and the notifications. The setting is the app's,
   * not the notification surface's, so it lives with the renderer and survives
   * in `localStorage`.
   */
  function toggleMute(next?: boolean) {
    muted.value = typeof next === "boolean" ? next : !muted.value
    try {
      localStorage.setItem(MUTE_KEY, String(muted.value))
    } catch {
      /* storage unavailable */
    }
  }

  /** Play the chime once, so the user can check the audio without waiting. */
  function testSound() {
    playAttentionChime()
  }

  /**
   * Start the attention policy, and follow a notification click back to its
   * conversation.
   */
  function start(handlers: { onFocusSession?: (sessionID: string) => void } = {}) {
    // Unlock audio on the first interaction, for platforms that insist on one.
    prepareAudio()

    // A system resume re-enumerates the audio device; the long-lived context
    // cannot follow it, so rebuild it before the next chime.
    bridge?.audio?.onReset(() => resetAudio())

    // The web chat app's tabs report into the main process, which sends the
    // picture here; every change to it moves the signature above.
    webchat.start()

    watch(signature, () => announce(), { immediate: true })

    bridge?.attention?.onFocusSession((sessionID) => {
      if (sessionID) handlers.onFocusSession?.(sessionID)
    })
  }

  return { muted, start, toggleMute, testSound }
}

export type AttentionStore = ReturnType<typeof useAttention>
