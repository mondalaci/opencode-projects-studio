<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { ChevronRight } from "lucide-vue-next"
import type { SessionMessage } from "@/api/types"
import MessageItem from "./MessageItem.vue"
import Caret from "./Caret.vue"
import Spinner from "./Spinner.vue"
import ThreadPrompts from "./ThreadPrompts.vue"
import ReplyWave from "./ReplyWave.vue"
import { useChat } from "@/stores/chat"
import { useSessionState } from "@/stores/sessionState"
import { compactReading } from "@/stores/reading"
import { collapsedTurns, stepSummary } from "@/utils/compact"
import { findJumpRequest } from "@/stores/find"
import { replyWaveTest } from "@/stores/shortcuts"

const { messages, conversation, loading, currentSessionID, scrollToBottomRequest, contentBelow, pendingForms, pendingPermissions, isBusy, awaitingUser, turnAnchor } = useChat()
const sessionState = useSessionState()

const viewport = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
const pinned = ref(true)

/**
 * The conversation whose end has already been acknowledged, so settling at the
 * bottom does not publish the view again on every follow or resize.
 */
let acknowledgedEnd: string | null = null

/**
 * Tell the session state that the reader has reached the visible end of this
 * conversation. Only a focused, loaded thread that is at the bottom counts; a
 * reply that landed above the fold keeps its conversation unread until the
 * reader scrolls down to it.
 */
function acknowledgeEnd() {
  const id = currentSessionID.value
  if (!id || loading.value || acknowledgedEnd === id) return
  if (typeof document !== "undefined" && (document.hidden || !document.hasFocus())) return
  acknowledgedEnd = id
  sessionState.markSeen(id)
}

/** Bumped whenever the new-reply wave should play from the start. */
const waveTrigger = ref(0)

function playReplyWave() {
  waveTrigger.value += 1
}

// The test shortcut plays the same wave on demand, wherever the thread is.
watch(replyWaveTest, playReplyWave)

/**
 * Completed assistant replies already seen in this conversation, so only the
 * moment a reply finishes counts as news. Opening a conversation, switching to
 * another one or coming back from a diff fills this with what was already
 * completed: those replies are history, not something that just arrived below
 * the reader.
 */
const knownCompleted = new Set<string>()
let knownCompletedSession: string | null = currentSessionID.value

function seedCompletedReplies() {
  knownCompletedSession = currentSessionID.value
  knownCompleted.clear()
  for (const message of messages.value) {
    if (message.type === "assistant" && message.time?.completed) knownCompleted.add(message.id)
  }
}

function hasReplyText(message: SessionMessage): boolean {
  return (
    message.type === "assistant" &&
    message.content.some((block) => block.type === "text" && block.text.trim().length > 0)
  )
}

/**
 * When a reply with text finishes while the reader is above the end of the
 * thread, play the green wave from below. A step that ends mid-turn counts too:
 * it is still a reply that landed out of view, and the final answer will bring
 * the wave again if the reader is still reading back.
 */
function noteCompletedReplies() {
  if (currentSessionID.value !== knownCompletedSession) {
    seedCompletedReplies()
    return
  }
  const fresh: SessionMessage[] = []
  for (const message of messages.value) {
    if (message.type === "assistant" && message.time?.completed && !knownCompleted.has(message.id)) {
      fresh.push(message)
    }
  }
  for (const message of messages.value) {
    if (message.type === "assistant" && message.time?.completed) knownCompleted.add(message.id)
  }
  if (loading.value || !fresh.length || pinned.value) return
  if (fresh.some(hasReplyText)) playReplyWave()
}

watch(
  () =>
    messages.value
      .filter((message) => message.type === "assistant" && message.time?.completed)
      .map((message) => message.id)
      .join("\u0000"),
  noteCompletedReplies,
  { flush: "post" },
)

/**
 * Where the reader left each conversation: the message they had at the top of
 * the thread and where it sat, whether they were following the end, and the
 * turns they had opened again in the compact view.
 *
 * Coming back to a conversation should land on the line they were reading, not
 * on the last one — leaving it, opening another and returning is not a request to
 * skip to the end. A conversation they left at its end is remembered as such and
 * still followed on return, so a turn streaming there picks up exactly where it
 * would have. The opened turns belong here too: a folded turn is shorter, so
 * putting the reader back without it would land them on a different line.
 *
 * A conversation this view has not shown yet has no entry, and opens at its end,
 * which is where a reader who has never been in it wants to start.
 */
interface Place {
  /** The offset from the top of the thread, for a row that is no longer there. */
  top: number
  /** The row at the top edge of the thread, and its own offset from that edge. */
  anchor: { id: string; offset: number } | null
  pinned: boolean
  opened: Set<string>
}

const places = new Map<string, Place>()

/** What the scrollbar's ticks mark: the prompts, in the order they were asked. */
const promptIDs = computed(() => conversation.value.filter((message) => message.type === "user").map((message) => message.id))

/**
 * Turns the reader has opened again in the compact view, by the prompt that
 * opened them. Expansion belongs to the view rather than to the conversation, but
 * it is remembered per conversation: coming back to one shows the turns that were
 * opened in it, and leaves another conversation's folded.
 */
const opened = ref<Set<string>>(new Set())

/**
 * Whether the newest turn is still going: streaming, retrying, or parked on a
 * question or permission. Only that turn keeps its steps in view; every turn
 * before it has ended and folds completely.
 */
const running = computed(() => isBusy.value || awaitingUser.value)

const collapsed = computed(() => collapsedTurns(conversation.value, compactReading.value, running.value))

/** One row per message, with what the compact view makes of it. */
interface Row {
  message: SessionMessage
  /** What the turn's summary line says, when this row is where it is drawn. */
  summary: string | null
  /** The prompt that opened the row's turn: what an opened turn is remembered by. */
  key: string
  /** Whether the row's steps are folded away. */
  compacted: boolean
  /** Cards the compact view folds because the turn draws their picture. */
  hiddenPictures: Set<number> | null
  /** Steps the compact view keeps because the turn has not written over them. */
  trailingSteps: Set<number> | null
}

const rows = computed<Row[]>(() =>
  conversation.value.map((message) => {
    const turn = collapsed.value.get(message.id) ?? null
    return {
      message,
      summary: turn && turn.anchor === message.id ? stepSummary(turn) : null,
      key: turn?.key ?? "",
      compacted: !!turn && !opened.value.has(turn.key),
      hiddenPictures: turn?.hidden.get(message.id) ?? null,
      trailingSteps: turn?.trailing.get(message.id) ?? null,
    }
  }),
)

/** Fold a turn's steps away again, or open them. */
function toggleTurn(key: string) {
  const next = new Set(opened.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  opened.value = next
}

// Distance (px) from the bottom that still counts as "at the bottom".
const BOTTOM_EPSILON = 8

/**
 * How close to the end, in screens, the reader has to get for a scroll toward it
 * to count as a return to the live end rather than as reading back through the
 * conversation.
 *
 * A screenful, because that is what "I scrolled down to the new messages" looks
 * like: the reader stops when the reply is in view, not on the last pixel. The
 * old rule re-attached only within `BOTTOM_EPSILON` of the end, so during a
 * stream — where the end moves away as they scroll — they stopped just short of
 * it and the thread fell behind with the follow still off, which is the
 * "scrolling down does not make it follow" that kept coming back.
 */
const RETURN_SCREENS = 1

/**
 * How far down the reader has to have come, in one run, for a scroll inside that
 * last screen to count as asking for the end again.
 *
 * Travel, not the distance to the end, because while a turn writes the end keeps
 * moving away from them: a reader who scrolls down to the newest text can be as
 * far from it as when they started, and the distance alone would never see them
 * arrive.
 *
 * A run since the last upward move, not a share of the way back up. A share was
 * a number the reader could never come back from when the thread had added to it:
 * every upward change of the offset counted as their travel — including the ones
 * the thread made on its own, a row above re-laying out shorter or an estimate
 * becoming a real height — so the reader had to undo half of a distance they
 * never went. Scrolling all the way back into view did not reach it, and the
 * follow stayed off for the rest of the turn: the thread sitting still while the
 * reply ran on below the fold.
 *
 * A run has to be long enough to be a decision: a nudge of a few pixels back down
 * after nudging up is reading *around* the end, not returning to it, and the
 * follow would take the whole tail as the answer to it.
 */
const RETURN_RUN = 120

/** How far down the reader has come since they last went up. */
let returned = 0

/**
 * Arm the follow again, at the end of the conversation, forgetting the trip the
 * reader made away from it.
 */
function armFollow() {
  returned = 0
  pinned.value = true
}

/** Stop following: the reader has taken the thread somewhere of their own. */
function disarmFollow() {
  pinned.value = false
  acknowledgedEnd = null
}

/**
 * How long after an input that can scroll the thread the offset moving is still
 * read as the reader's own doing: a wheel, a touch drag, a scroll key, a pointer
 * on the thread's own furniture.
 *
 * A scroll event is not evidence of a reader. The browser moves the offset itself
 * whenever the thread's extent changes under it: a row above the fold re-lays out
 * shorter, the reply above the top edge is written over, an estimate becomes a
 * real height, and Chrome's own scroll anchoring answers by pulling the offset
 * back. Those arrive as scroll events exactly like the reader's, and one of them
 * taken as "the reader has gone up the conversation" switches the follow off for
 * the rest of the turn — no scroll of the thread's own can ever switch it back
 * on, because the follow is what would have done the scrolling. That is a follow
 * that stops on its own, in the middle of a reply, with nothing to point at:
 * exactly the failure that came back after every previous fix.
 *
 * So the reader is what the input says, not what the offset says — and what the
 * input says is read for what it can actually do to this thread (see
 * `onKeyIntent` and `onThread`), because a window opened by an input that cannot
 * scroll it is how the follow kept turning off at the moment a reply was sent.
 * The window is generous because inertia outlives the gesture: a touch fling
 * keeps scrolling after the finger is up, and the thread has to keep recognizing
 * it as theirs.
 */
const INTENT_MS = 400
let intentAt = -Infinity
let pressing = false

function noteIntent() {
  intentAt = performance.now()
}

/**
 * The keys the browser scrolls with, and the only ones whose press says anything
 * about the thread's offset.
 *
 * The window used to hear every key, and that is what kept turning the follow
 * off. `Enter` sends a reply, the composer collapses under the thread a frame
 * later, and the browser moves the offset to keep the text under the reader
 * still. That move, arriving inside the window the key had opened, was read as
 * the reader going up the conversation — so the follow stood down at the exact
 * moment the answer to that prompt began to stream, and the reply ran on below
 * the fold for the rest of the turn, with nothing on screen to point at. That is
 * the report this was written for. A letter typed into the composer is no more
 * of a scroll than `Enter` is.
 */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "])

/**
 * Whether the key went to a field that owns it.
 *
 * A field takes the caret keys, the page keys and the space bar for itself, so
 * none of them scroll the thread while it holds the focus — the composer most of
 * all, where the reader writes the next prompt. A modified key is a shortcut
 * rather than an edit, which is how `Alt`+`↓` steps the thread while the composer
 * has the focus.
 */
function ownsKey(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT"
}

function onKeyIntent(event: KeyboardEvent) {
  if (!SCROLL_KEYS.has(event.key)) return
  if (!event.altKey && !event.ctrlKey && !event.metaKey && ownsKey(event.target)) return
  noteIntent()
}

/** Whether the thread moving right now is the reader's doing. */
function readingNow() {
  return pressing || performance.now() - intentAt <= INTENT_MS
}

/**
 * Where our own follow last put the thread, so the scroll event it raises is not
 * mistaken for a decision to detach from the bottom.
 *
 * A flag that says "a follow is in flight" would not do: the follow runs on the
 * frame a growth lands, so a reader who scrolled up in that same frame would have
 * their move swallowed as the echo of our own write and be pulled back to the
 * bottom. The position can tell the two apart, and a stale value is harmless —
 * it is a position the thread would only be at by being at the bottom anyway.
 */
let followed: number | null = null

/** The last offset seen, so a scroll event says which way the reader moved. */
let lastTop = 0
let touchY = 0

const lastAssistantID = computed(() => {
  for (let i = messages.value.length - 1; i >= 0; i--) {
    if (messages.value[i].type === "assistant") return messages.value[i].id
  }
  return null
})

/**
 * The reply the running turn is writing, if it has started one — the caret's only
 * home.
 *
 * The caret is the turn's heartbeat, so it blinks for as long as the turn runs —
 * while prose streams and while a tool call outlives the step that started it —
 * but only on a reply of *this* turn. The two are told apart by the mark the
 * store leaves where the turn began: a reply after the mark is this turn's,
 * while one at or before it belongs to a turn that has already ended, and a caret
 * left there blinks on the previous answer. That is what a rule reading only "the
 * newest assistant message" did — for a prompt just sent, whose own reply does
 * not exist yet, and for a slash command, which starts a turn without adding a
 * message at all.
 *
 * A turn this view did not start — a session opened while it is already running —
 * carries no mark, and falls back to the unfinished message: a reply that was
 * never completed is one still being written.
 *
 * A turn parked on a question or a permission is waiting for the reader, not the
 * model, so no reply of its own carries the caret yet: a cursor above the card
 * would promise something nothing is keeping.
 */
const turnReply = computed(() => {
  if (!isBusy.value || awaitingUser.value) return null
  const list = conversation.value
  let at = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].type === "assistant") {
      at = i
      break
    }
  }
  const reply = at < 0 ? null : list[at]
  if (!reply || reply.type !== "assistant") return null
  const anchor = list.findIndex((message) => message.id === turnAnchor.value)
  if (anchor >= 0) return at > anchor ? reply : null
  return reply.time?.completed ? null : reply
})

/**
 * A running turn with no reply of its own yet: the caret waits under the last
 * message, in the column the reply's text will fill, instead of blinking on an
 * answer that has already ended.
 *
 * This is the turn's heartbeat whenever the thread has nothing else to show —
 * the moment between a prompt and the first token of its step, a session opened
 * while its turn is waiting on the model, and the moment between two steps. It
 * used to be drawn only when the newest message was the prompt, which left a turn
 * adopted from the server (no mark of where it began) with no caret at all: its
 * last reply was completed, so there was nothing for `turnReply` to hang one on,
 * and the newest side was the assistant, so the row was withheld. The turn then
 * looked dead — no progress anywhere — while the stop button said otherwise.
 *
 * The turn's own reply always wins when it has one. A prompt sent while a turn is
 * still writing lands *after* the reply it is adding to, and so does a question's
 * typed answer, which the conversation weaves in where the tool asked; the reply
 * above keeps its caret there, so `turnReply` is set and this row stays away
 * rather than putting a second heart under the turn.
 */
const waiting = computed(() => isBusy.value && !awaitingUser.value && !turnReply.value)

/** Whether the thread is showing the end of the conversation. */
function atEnd(el = viewport.value) {
  return !!el && el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_EPSILON
}

/**
 * The message rows as last collected, and whether the conversation has changed
 * since.
 *
 * Locating the row under an edge is a walk of the content's messages, and the
 * thread is the wrong place to do one per scroll frame: a long conversation is
 * hundreds of thousands of nodes. The rows' ids are what change when the thread
 * is rebuilt — a streamed token replaces the messages but not the rows — so the
 * list is collected again on that and not on every scroll.
 */
let messageRows: HTMLElement[] = []
let messageRowsStale = true

watch(
  () => rows.value.map((row) => row.message.id).join("\u0000"),
  () => {
    messageRowsStale = true
  },
)

function messageRowList(): HTMLElement[] {
  const root = content.value
  if (!root) return []
  // A row the browser has thrown away — the thread rebuilt for the same
  // conversation, or one of its messages replaced — is not a list to search.
  if (messageRowsStale || !messageRows.every((row) => row.isConnected)) {
    messageRows = [...root.querySelectorAll<HTMLElement>("[data-message-id]")]
    messageRowsStale = false
  }
  return messageRows
}

/**
 * The message row the reader has at the top of the thread, and how far its own
 * top sits from that edge — negative when the row begins above it.
 *
 * The offset from the top of the thread would do for a conversation whose height
 * never changed, but the rows away from the viewport are laid out at an estimated
 * height until they have been on screen (the bubbles' `content-visibility`), and
 * the thread is rebuilt when it comes back. The same offset then points at a
 * different message, so the message itself is what is remembered and what the
 * thread is put back onto.
 *
 * The rows sit in document order and so their tops only ever go down: the row
 * under the edge is the first whose bottom is below it, found by bisection.
 */
function anchorAt(el: HTMLElement): Place["anchor"] {
  const list = messageRowList()
  const edge = el.getBoundingClientRect().top
  let low = 0
  let high = list.length - 1
  let found: HTMLElement | null = null
  while (low <= high) {
    const mid = (low + high) >> 1
    if (list[mid].getBoundingClientRect().bottom <= edge) low = mid + 1
    else {
      found = list[mid]
      high = mid - 1
    }
  }
  const id = found?.dataset.messageId
  if (!found || !id) return null
  return { id, offset: found.getBoundingClientRect().top - edge }
}

/** Keep where the reader is, so this conversation can be re-entered there. */
function remember() {
  const el = viewport.value
  const id = currentSessionID.value
  // The loading spinner is standing in for the conversation, so its geometry
  // says nothing about where the reader is in it.
  if (!el || !id || loading.value) return
  places.set(id, {
    top: el.scrollTop,
    // A conversation at its end is followed there again; only a place higher up
    // needs the message it was on.
    anchor: pinned.value ? null : anchorAt(el),
    pinned: pinned.value,
    opened: opened.value,
  })
}

function onScroll() {
  const el = viewport.value
  if (!el) return
  const top = el.scrollTop
  const moved = top - lastTop
  // Which way this event moved the thread. Read before the follow's own echo is
  // discounted below, so the next event compares against where we actually are.
  const down = moved > 0.5
  lastTop = top
  if (followed !== null) {
    const ours = followed
    followed = null
    // Our own follow coming back. Anything else is the reader's move, and it is
    // judged below.
    if (Math.abs(top - ours) <= BOTTOM_EPSILON) {
      remember()
      return
    }
  }
  // While the thread is loading, the spinner stands in for the conversation and
  // the area is shorter than it was: the offset is clamped, and the viewport then
  // reports itself at the bottom from anywhere. That is the reload talking, not
  // the reader returning, and re-pinning on it would drag a long conversation to
  // its end as soon as the messages came back.
  if (loading.value) return
  const distance = el.scrollHeight - top - el.clientHeight
  // An offset that moved with no input behind it is the thread's own geometry —
  // a row above re-laid out, an estimate becoming real, the anchoring answer to
  // either — not the reader. It says nothing about the follow: leave the state
  // alone and, while following, put the end back under them now rather than
  // waiting for the next growth to do it.
  //
  // An offset that did not move at all is the same thing, and this one needs no
  // input to prove it: nothing the reader does leaves the thread exactly where it
  // was, while the thread growing, a turn folding away and the composer
  // collapsing all raise a scroll event for it. Read as the reader's, one of
  // those arriving in the window after `Enter` was the whole failure — the reply
  // running on below the fold from the first frame of the turn.
  if (!readingNow() || Math.abs(moved) < 0.5) {
    // Left at the end by the geometry, the follow belongs on: that is where a
    // conversation continues, and being at the end of it is not reading back.
    if (distance <= BOTTOM_EPSILON) {
      armFollow()
      acknowledgeEnd()
    } else pinToBottom()
    remember()
    return
  }
  // The reader's own travel, up or down. Content growth moves the end of the
  // thread, not the offset the reader is at, so a difference in the offset is
  // what they did rather than what the reply did.
  if (moved < -0.5) returned = 0
  else if (moved > 0.5 && !pinned.value) returned += moved
  // Any scroll of the reader's own that leaves the bottom detaches immediately,
  // so even a small scroll-up during streaming sticks instead of being pulled
  // back. Going the other way, a reader who comes back down deliberately, inside
  // the last screenful, is asking for the live end: follow again, and let the
  // follow carry them there as the reply grows. The scroll itself does not take
  // them: writing the end under their hand is the jump they did not ask for, and
  // in a thread at rest nothing would follow it anyway.
  //
  // Only while a turn is writing, though, because that is the only time the end
  // moves away from them and so the only time stopping short of it needs
  // forgiving. In a conversation at rest the end stays where it is and they can
  // reach it themselves; resuming the follow on the way there would take the
  // next growth — a folded turn opened, an image settling — as a reason to drag
  // them past what they were reading.
  const band = el.clientHeight * RETURN_SCREENS
  const returning = down && isBusy.value && returned >= RETURN_RUN && distance <= band
  if (distance <= BOTTOM_EPSILON || returning) {
    armFollow()
    acknowledgeEnd()
  } else disarmFollow()
  remember()
}

function detach() {
  disarmFollow()
}

/**
 * Whether this scroll will be taken by a part of a message that scrolls on its
 * own — a tool's output, a reasoning block, a long notice — rather than by the
 * thread.
 *
 * Such a part takes the wheel first and the thread stays exactly where it is,
 * so a scroll over it says nothing about the reader leaving the end of the
 * conversation. Reading back through a tool's output is not leaving it, and
 * treating it as if it were stopped the follow while the thread was still at
 * the end — where no scroll of its own can ever start it again, because there
 * is nothing left to scroll. The conversation then sat still while the reply
 * went on below the fold, and scrolling down did not bring it back: the thread
 * was already at its end, so the wheel had nothing to move.
 *
 * `deltaY` is negative for a scroll toward the start, which is the only
 * direction that can leave the end.
 */
function takenByPart(path: EventTarget[], deltaY: number): boolean {
  for (const node of path) {
    if (node === viewport.value) return false
    if (!(node instanceof HTMLElement)) continue
    const overflow = getComputedStyle(node).overflowY
    if (overflow !== "auto" && overflow !== "scroll") continue
    // Where the part has somewhere to go, the browser gives it the scroll and
    // never passes it on to the thread.
    if (deltaY < 0 ? node.scrollTop > 0.5 : node.scrollHeight - node.clientHeight - node.scrollTop > 0.5) {
      return true
    }
  }
  return false
}

function onWheel(event: WheelEvent) {
  const el = viewport.value
  if (!el) return
  // The gesture is the reader's whatever the wheel ends up moving, and the scroll
  // it raises arrives a moment later: say so before the offset moves, so the
  // follow reads the move as theirs even when it is a child that took it.
  noteIntent()
  if (event.deltaY < 0) {
    if (!takenByPart(event.composedPath(), event.deltaY)) detach()
    return
  }
  // Down with nowhere further down to go: the thread is already at the end, so
  // no scroll of its own will ever come to say so. Take the wheel itself as the
  // reader asking for the end, and follow again.
  if (event.deltaY > 0 && atEnd(el)) armFollow()
}

function onTouchStart(event: TouchEvent) {
  touchY = event.touches[0]?.clientY ?? 0
  noteIntent()
}

function onTouchMove(event: TouchEvent) {
  noteIntent()
  // A finger moving down scrolls toward the start, and says as little about
  // leaving the end as a wheel does when a part of a message takes it.
  if ((event.touches[0]?.clientY ?? 0) > touchY + 4 && !takenByPart(event.composedPath(), -1)) detach()
}

/**
 * Whether a press landed on the thread's own furniture: the thread itself, the
 * scrollbar in its gutter, or the prompt buttons hung beside it.
 *
 * That is the only place a click or a drag can move the conversation, and so the
 * only place a press says the reader is scrolling it. Scoped to that region on
 * purpose: "anywhere in the window" included the composer, and a click on Send
 * was then read as a scroll the moment the composer's own collapse moved the
 * thread's geometry.
 */
function onThread(target: EventTarget | null): boolean {
  const host = viewport.value?.parentElement ?? null
  return !!host && target instanceof Node && host.contains(target)
}

/** Whether the pointer that is down, or just came up, was pressed on the thread. */
let pressedThread = false

/**
 * The inputs that scroll the thread without passing through its wheel or touch
 * handlers: a scroll key, the scrollbar, the prompt buttons hung beside the
 * thread, a drag across the conversation itself.
 *
 * On the window rather than on the thread because a press on a prompt button is
 * not delivered to the thread, and because a press that begins in the thread may
 * end anywhere. What all of them share is that they can actually move this
 * thread, which is what `onThread` asks — and why a press anywhere else in the
 * window (the composer, the header, the sidebar) says nothing about the follow.
 *
 * `pressing` is the long form of the same thing: while a button is held the
 * thread may be dragged for as long as the reader likes, and the drag's scroll
 * events have to keep counting as theirs.
 */
function onPress(event: PointerEvent) {
  pressedThread = onThread(event.target)
  pressing = pressedThread
  if (pressedThread) noteIntent()
}

function onRelease() {
  pressing = false
  // A release is the reader's scroll only where the press could have moved the
  // thread. Every other click — Send, a project, a toolbar button — moves
  // nothing, and the window it used to open was then blamed for the geometry
  // that followed it.
  if (pressedThread) noteIntent()
  pressedThread = false
}

function onBlur() {
  pressing = false
  pressedThread = false
}

/**
 * Put the end of the conversation at the bottom edge, if the reader is there.
 *
 * Whether the find bar is open says nothing about it: a reader who is at the end
 * and searches is still reading the end, and the reply has to keep following
 * under them. What takes the follow away is the bar moving the thread to a match
 * — that is the reader leaving the end, and it is reported by `findJumpRequest`.
 */
function pinToBottom() {
  const el = viewport.value
  if (!el || !pinned.value) return
  el.scrollTop = el.scrollHeight
  followed = el.scrollTop
  remember()
  acknowledgeEnd()
}

/** The same, once the update that asked for it has reached the DOM. */
async function scrollToBottom() {
  await nextTick()
  pinToBottom()
}

/**
 * The find bar has taken the reader to a match: that is a place of their own,
 * somewhere up the conversation, so the live end stops being followed until they
 * come back down to it. Without this the follow would undo the jump on the next
 * growth of a streaming reply — which is why the bar used to stop the follow
 * outright, leaving a reader who scrolled back to the end unable to make the
 * thread follow the reply again.
 */
watch(findJumpRequest, () => disarmFollow())

/**
 * Put the reader back where they left this conversation, once it is on screen.
 *
 * Called when the shell finishes loading a conversation — and when the thread is
 * mounted again over one that is already loaded. A conversation left at its end
 * is followed again, while one left higher up is simply put back there, without
 * the follow taking it anywhere.
 *
 * The offset is where this starts, but the row it was read off is what decides:
 * the rows away from the viewport are laid out at estimated heights after the
 * thread is rebuilt, so the same offset can land on a different message. The
 * anchored row is put back at the edge it was at instead — and the correction is
 * repeated by the callers' second pass, which is what settles it once those
 * estimates have become real heights around the place it landed.
 */
async function restoreScroll() {
  await nextTick()
  const el = viewport.value
  const id = currentSessionID.value
  if (!el) return
  const place = id ? places.get(id) : undefined
  if (!place || place.pinned) {
    armFollow()
    pinToBottom()
    return
  }
  disarmFollow()
  followed = null
  el.scrollTop = place.top
  const row = place.anchor
    ? messageRowList().find((item) => item.dataset.messageId === place.anchor?.id)
    : undefined
  if (row && place.anchor) {
    const edge = el.getBoundingClientRect().top
    el.scrollTop += row.getBoundingClientRect().top - edge - place.anchor.offset
  }
  lastTop = el.scrollTop
  returned = 0
}

/**
 * Follow the conversation as the thread grows.
 *
 * Watching the message list is not enough. The list is replaced on every delta,
 * but the height it gives the thread arrives a frame later, and some growth the
 * store never sees at all: an image or a diagram settling into its layout, a
 * code block highlighted after it was inserted, a message the browser had only
 * estimated the size of (the thread's `content-visibility`) being laid out for
 * real once it came into view. A follow that wrote `scrollTop = scrollHeight`
 * from the estimated height landed short of the end, and nothing asked it to
 * try again — the reply went on below the fold while the view sat above it.
 *
 * What the follow needs to know is not what changed but that the thread got
 * taller, so the content's own box is what is watched. The observer runs with
 * the layout that grew the thread, so the follow is applied in the same frame
 * as the growth rather than a frame late, and it is a no-op for a reader who
 * has gone up the conversation.
 */
let follower: ResizeObserver | null = null

watch(
  content,
  (element) => {
    follower?.disconnect()
    follower = null
    if (!element) return
    follower = new ResizeObserver(() => pinToBottom())
    follower.observe(element)
  },
  // The ref holds an element only once the loading spinner is gone.
  { flush: "post" },
)

onBeforeUnmount(() => {
  remember()
  follower?.disconnect()
  follower = null
  window.removeEventListener("pointerdown", onPress, true)
  window.removeEventListener("pointerup", onRelease, true)
  window.removeEventListener("pointercancel", onRelease, true)
  window.removeEventListener("keydown", onKeyIntent, true)
  window.removeEventListener("blur", onBlur)
})

watch(loading, (value) => {
  if (!value) {
    seedCompletedReplies()
    void restoreScroll()
    // The frame after, as on mount: the rows around the place the reader is put
    // back on were laid out from an estimated height until they were on screen,
    // and this is the pass that settles the position against their real ones.
    requestAnimationFrame(() => void restoreScroll())
  }
})

watch(scrollToBottomRequest, () => {
  armFollow()
  void scrollToBottom()
})

/**
 * Publish the one thing the chrome outside the thread cannot see: whether the
 * conversation continues below the fold. The button that answers it hangs at the
 * bottom of the window, in the composer's row, and only this element's scroll
 * geometry knows the answer.
 *
 * A conversation still loading has no geometry to answer with, so the button
 * waits for the messages rather than flashing up on the empty spinner.
 */
watch(
  [pinned, loading],
  () => {
    contentBelow.value = !pinned.value && !loading.value
  },
  { immediate: true },
)

watch(
  currentSessionID,
  (id) => {
    // The conversation arriving takes back the state it was left in: a reader who
    // was higher up must not be pulled to the bottom while it loads, and the
    // turns they had opened there are opened again.
    const place = id ? places.get(id) : undefined
    acknowledgedEnd = null
    if (!place || place.pinned) armFollow()
    else disarmFollow()
    opened.value = new Set(place?.opened ?? [])
    knownCompletedSession = id
    knownCompleted.clear()
    followed = null
    lastTop = 0
    returned = 0
  },
  { flush: "post" },
)

/**
 * A question or a permission card is appended to the conversation, which grows
 * the thread without touching `messages`. Follow it the way a new message is
 * followed, so an ask that arrives while the view is pinned does not end up
 * below the fold. `scrollToBottom` is a no-op while the reader has scrolled up.
 */
watch(
  [() => pendingForms.value.length, () => pendingPermissions.value.length],
  ([forms, permissions], [wasForms, wasPermissions]) => {
    if (forms > wasForms || permissions > wasPermissions) void scrollToBottom()
  },
)

/**
 * Opening the thread — first load, a session switch, or coming back from the
 * diff view, which unmounts it — shows the conversation where the reader left
 * it, or at its end when they have never been in it. The follow is armed from
 * the same memory: a conversation left at its end is still followed as it grows,
 * while one left higher up is not dragged down first. The frame after covers
 * content that takes a moment to lay out, such as images and highlighted code.
 */
onMounted(() => {
  // Capture, so a press a part of the thread stops from bubbling is still seen,
  // and so the window's own listeners cannot be left behind by a `stopPropagation`.
  window.addEventListener("pointerdown", onPress, true)
  window.addEventListener("pointerup", onRelease, true)
  window.addEventListener("pointercancel", onRelease, true)
  window.addEventListener("keydown", onKeyIntent, true)
  window.addEventListener("blur", onBlur)
  const place = currentSessionID.value ? places.get(currentSessionID.value) : undefined
  if (!place || place.pinned) armFollow()
  else disarmFollow()
  if (place) opened.value = new Set(place.opened)
  seedCompletedReplies()
  void restoreScroll()
  requestAnimationFrame(() => void restoreScroll())
})
</script>

<template>
  <div class="thread-host">
    <div
      ref="viewport"
      class="thread"
      @scroll="onScroll"
      @wheel="onWheel"
      @touchstart.passive="onTouchStart"
      @touchmove.passive="onTouchMove"
    >
      <div v-if="loading" class="loading"><Spinner :size="18" /></div>

      <template v-else>
        <!-- One element for the whole conversation, so that a reply growing
             while the reader is somewhere else still moves what hangs off the
             scrollbar: the marks are placed by the height of this, and a message
             arriving above them is not the only thing that changes it. -->
        <div ref="content" class="content">
          <template v-for="row in rows" :key="row.message.id">
            <!-- The steps the compact view folded away, in one line where the
                 first of them would have been. A click brings the turn back
                 whole, in its own order, and folds it away again. -->
            <div v-if="row.summary" class="steps">
              <button
                type="button"
                class="steps-toggle"
                :aria-expanded="!row.compacted"
                :title="`${row.compacted ? 'Show' : 'Hide'} ${row.summary}`"
                @click="toggleTurn(row.key)"
              >
                <ChevronRight :size="13" class="steps-chevron" :class="{ open: !row.compacted }" />
                <span>{{ row.summary }}</span>
              </button>
            </div>

            <MessageItem
              :message="row.message"
              :streaming="row.message.id === lastAssistantID && row.message.type === 'assistant' && !row.message.time?.completed"
              :caret="row.message.id === turnReply?.id"
              :latest="row.message.id === lastAssistantID"
              :compact="row.compacted"
              :hidden-pictures="row.hiddenPictures"
              :trailing-steps="row.trailingSteps"
            />
          </template>

          <!-- The caret of a turn that has not begun to answer: it hangs below the
               prompt, where the reply it is waiting for will be drawn. -->
          <div v-if="waiting" class="caret-row"><Caret /></div>

          <!-- Turn-level widgets the app weaves into the conversation: questions
               and permission cards sit after the last message, above the
               composer. -->
          <slot />

          <div class="spacer"></div>
        </div>
      </template>
    </div>

    <ReplyWave :trigger="waveTrigger" />

    <ThreadPrompts :body="viewport" :content="content" :ids="promptIDs" />
  </div>
</template>

<style scoped>
/* A frame around the scrolling thread for the ticks to be positioned in: they
   belong on the scrollbar, which is a child's furniture and not the thread's. */
.thread-host {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
}
.thread {
  flex: 1;
  overflow-y: auto;
  /* A conversation never scrolls sideways. Parts that are genuinely wider than
     the column — a code block, a table or a diagram — carry their own scrollbar,
     so anything left over is a line that failed to wrap: it should be clipped
     rather than drag the whole conversation out of view. */
  overflow-x: hidden;
  padding: 20px 20px 0;
  /* Message metadata hangs in the gutter outside the content column, and how
     much gutter there is depends on this element's width — not the window's,
     which the sidebar and the source-control panel also eat into. So the thread
     is a query container, and `MessageItem` asks it whether there is room. */
  container: thread / inline-size;
  /* No `scroll-behavior: smooth`: the animation fires intermediate scroll
     events that re-pin the view to the bottom mid-follow, fighting a user who
     is scrolling up. Programmatic follows are instant instead. */
  /* Reserve a symmetric gutter so a scrollbar does not shift the centered
     content column off the composer's center. */
  scrollbar-gutter: stable both-edges;
  /* The bar is still here — it keeps its width, and dragging it still scrolls —
     but it is not painted: the theme pads a scrollbar's painted thumb inside the
     track, and that padding is several times the height of the marks hanging off
     this thread, so the browser's thumb and the marks could never line up.
     `ThreadPrompts` draws the thumb instead, from the same arithmetic the marks
     use. */
  scrollbar-color: transparent transparent;
}
.loading {
  display: grid;
  place-items: center;
  height: 100%;
  color: var(--text-muted);
}
/* The caret of a turn whose reply has not started. It stands in the column the
   reply's text will fill — past the avatar gutter every reply leaves — so it
   blinks where the answer is about to appear, under the prompt that asked for
   it. The row is the height a message's own row is, so the prompt and the cursor
   keep the spacing they would have had. */
.caret-row {
  max-width: var(--content-width);
  margin: 0 auto;
  width: 100%;
  padding: 10px 0 10px calc(28px + 12px);
}
/* The line that stands where a turn's steps were folded away: a disclosure in
   the muted mono the notes use, in the same column the reply's text fills, so it
   reads as the conversation's own furniture rather than as a message. */
.steps {
  max-width: var(--content-width);
  margin: 0 auto;
  width: 100%;
  padding: 1px 0;
  /* Past the avatar gutter the reply leaves, the way a note row is. */
  padding-left: calc(28px + 12px);
}
.steps-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 6px 2px 4px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  cursor: pointer;
}
.steps-toggle:hover {
  background: var(--bg-hover);
  color: var(--text-muted);
}
.steps-chevron {
  flex: none;
  transition: transform 0.15s ease;
}
.steps-chevron.open {
  transform: rotate(90deg);
}
.spacer {
  height: 12px;
}
</style>