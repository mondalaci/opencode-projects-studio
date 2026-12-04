<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue"
import { desktopBridge } from "@/api/desktop"
import { sessionFromHref } from "@/utils/linkify"

/**
 * The address a link points at, shown beside the pointer while it is on the link.
 *
 * A browser answers this at the foot of its window, but the studio's window is
 * Chromium without that chrome, so a link was the one control that gave nothing
 * away before it was clicked. A reply often writes the destination as words
 * rather than as the address, and a path does not even look like a link, so
 * recognizing a local file rather than a page — or catching a host that is not
 * the one expected — meant opening first and reading the result afterwards.
 *
 * It hangs from the pointer rather than from a fixed corner: the reader is
 * already looking at the link, and the address of the one under the cursor is
 * what is being asked about. It rides along as the pointer crosses a long link,
 * so the two stay together however wide the sentence is.
 *
 * The listeners live on the document because the links do not belong to one
 * component: rendered markdown, tool output and quoted prompts bring hundreds of
 * anchors nobody here mounted. Only the desktop app takes part — a plain browser
 * shows the destination itself, and a second copy beside the cursor would be
 * one of two.
 */
const desktop = Boolean(desktopBridge())

/** The address on screen, or "" for none. */
const address = ref("")

/** Whether the pill has been placed and may be seen. */
const visible = ref(false)

/** Where the pill is drawn, in the window's coordinates. */
const position = ref({ left: 0, top: 0 })

/** The pill itself, measured once it is drawn. */
const pill = ref<HTMLElement | null>(null)

/**
 * The link the preview describes, so that leaving it — and nothing else — takes
 * the preview down. Moving the pointer between the link's own children fires the
 * same events, and the children are not a different destination.
 */
let showing: HTMLAnchorElement | null = null

/** The point the pill hangs from: the pointer, or the corner of a focused link. */
let point = { x: 0, y: 0 }

/** The pill's size as last drawn, so a placement at a window edge needs no read. */
let measured = { width: 0, height: 0 }

/** Far enough from the pointer not to sit on the arrow, close enough to read as one thing. */
const GAP_X = 14
const GAP_Y = 18
const MARGIN = 8

/**
 * Put the pill just below and right of the point, and flip it to the other side
 * of it where the window ends, so the address is never cut off by an edge.
 */
function place(x: number, y: number) {
  point = { x, y }
  let left = x + GAP_X
  let top = y + GAP_Y
  if (left + measured.width > window.innerWidth - MARGIN) left = x - measured.width - GAP_X
  if (top + measured.height > window.innerHeight - MARGIN) top = y - measured.height - GAP_Y
  position.value = {
    left: Math.max(MARGIN, left),
    top: Math.max(MARGIN, top),
  }
}

/**
 * What to show for a link, or "" when the address would say nothing useful.
 *
 * The href is shown as it was written: that is what a reader copies or judges,
 * and resolving a relative one against the app's own loopback origin would only
 * put the window's hostname in front of every path. A bare fragment cannot lead
 * anywhere from a message, and a conversation link opens inside the studio, so
 * neither is an address to weigh before clicking.
 *
 * An image wrapped in a link is the one anchor whose address a click does not
 * follow — the thread enlarges the image instead — so announcing it would
 * promise a destination the click does not visit.
 */
function addressOf(anchor: HTMLAnchorElement): string {
  const href = (anchor.getAttribute("href") ?? "").trim()
  if (!href || href.startsWith("#")) return ""
  if (sessionFromHref(href)) return ""
  if (anchor.querySelector("img")) return ""
  return href
}

function anchorFrom(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null
  return target.closest("a[href]")
}

/**
 * Describe the link under the pointer.
 *
 * The pill is laid out and measured before it is shown: an address only becomes
 * as wide as the one it replaces once it has been drawn, and a placement made
 * with the previous width would put it at the wrong side of the pointer at the
 * window's edge and then hop to the right one. It is drawn `visibility: hidden`
 * rather than not at all for the same reason, so that measurement has a box.
 */
async function show(anchor: HTMLAnchorElement, x: number, y: number) {
  if (anchor === showing) return
  const href = addressOf(anchor)
  if (!href) {
    hide()
    return
  }
  showing = anchor
  address.value = href
  visible.value = false
  place(x, y)
  await nextTick()
  // The pointer may have left, or moved to another link, while this waited.
  if (showing !== anchor) return
  const element = pill.value
  if (element) measured = { width: element.offsetWidth, height: element.offsetHeight }
  // Placed at wherever the pointer is now, which the move handler has kept up.
  place(point.x, point.y)
  visible.value = true
}

function hide() {
  showing = null
  address.value = ""
  visible.value = false
}

function onOver(event: MouseEvent) {
  const anchor = anchorFrom(event.target)
  // Off every link: the pointer was on one that went away, or moved onto plain
  // text, which leaves nothing to describe.
  if (!anchor) {
    hide()
    return
  }
  show(anchor, event.clientX, event.clientY)
}

/** The pill keeps up with the pointer for as long as it is inside the link. */
function onMove(event: MouseEvent) {
  if (!showing) return
  place(event.clientX, event.clientY)
}

function onOut(event: MouseEvent) {
  const anchor = anchorFrom(event.target)
  if (!anchor || anchor !== showing) return
  const next = event.relatedTarget
  if (next instanceof Node && anchor.contains(next)) return
  hide()
}

/** Tabbing to a link has no pointer to hang from, so it hangs from the link. */
function onFocusIn(event: FocusEvent) {
  const anchor = anchorFrom(event.target)
  if (!anchor) return
  const box = anchor.getBoundingClientRect()
  show(anchor, box.right, box.bottom)
}

/*
 * A link the pointer rests on while the thread scrolls away means the address
 * shown is no longer under it, and a click clears the preview just as the opened
 * destination takes the window's attention. Both are listened for in the capture
 * phase, since a scrolling container does not bubble its own scroll events.
 */
function onScroll() {
  hide()
}

function onClick() {
  hide()
}

onMounted(() => {
  if (!desktop) return
  document.addEventListener("mouseover", onOver)
  document.addEventListener("mousemove", onMove, { passive: true })
  document.addEventListener("mouseout", onOut)
  document.addEventListener("focusin", onFocusIn)
  document.addEventListener("focusout", hide)
  document.addEventListener("scroll", onScroll, true)
  document.addEventListener("click", onClick, true)
  // The window going away takes the pointer with it without a last mouse event.
  window.addEventListener("blur", hide)
})

onBeforeUnmount(() => {
  if (!desktop) return
  document.removeEventListener("mouseover", onOver)
  document.removeEventListener("mousemove", onMove)
  document.removeEventListener("mouseout", onOut)
  document.removeEventListener("focusin", onFocusIn)
  document.removeEventListener("focusout", hide)
  document.removeEventListener("scroll", onScroll, true)
  document.removeEventListener("click", onClick, true)
  window.removeEventListener("blur", hide)
})
</script>

<template>
  <!-- Rendered even while hidden, so a new address can be measured before it is
       shown. The link itself already says all of this to a screen reader. -->
  <div
    ref="pill"
    class="link-preview"
    :class="{ shown: visible }"
    aria-hidden="true"
    :style="{ transform: `translate3d(${position.left}px, ${position.top}px, 0)` }"
  >
    {{ address }}
  </div>
</template>

<style scoped>
/*
 * Drawn by transform rather than by `left`/`top`, since it is repositioned on
 * every pointer move and that is the one of the two the compositor can follow.
 *
 * It keeps its box while hidden: a new address has to be laid out to learn how
 * wide it is, and the pill goes up only once it can be put in the right place.
 */
.link-preview {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 95;
  max-width: min(60vw, 480px);
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  /* A long path wraps rather than losing the file name at its end. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  box-shadow: var(--shadow);
  /* A preview is read, never aimed at. */
  pointer-events: none;
  visibility: hidden;
}
.link-preview.shown {
  visibility: visible;
}
</style>
