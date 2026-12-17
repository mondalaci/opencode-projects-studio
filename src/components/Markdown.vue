<script setup lang="ts">
import "katex/dist/katex.min.css"
import { computed, createApp, onBeforeUnmount, onMounted, ref, watch, type App as VueApp } from "vue"
import { openImage } from "@/stores/lightbox"
import { useFileViewer } from "@/stores/fileViewer"
import { useApp } from "@/stores/app"
import { useServer } from "@/stores/server"
import { desktopBridge } from "@/api/desktop"
import hljs from "highlight.js/lib/common"
import { sessionFromHref } from "@/utils/linkify"
import { renderMarkdown } from "@/utils/markdown"
import PronunciationBlock from "./PronunciationBlock.vue"
import { parsePronunciation } from "@/utils/pronunciation"

const props = defineProps<{
  text: string
  streaming?: boolean
  autoplay?: boolean
  /** Directory of the document this markdown came from, for pictures named relative to it. */
  baseDir?: string
}>()

/**
 * An image inside a message opens enlarged, and clicking it again brings back the
 * size it has in the thread. Handled by delegation so every image in rendered
 * markdown is covered, wherever it sits.
 */
function onImageClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  if (!target || target.tagName !== "IMG") return
  const image = target as HTMLImageElement
  event.preventDefault()
  openImage(image.currentSrc || image.src, image.alt)
}
const root = ref<HTMLElement | null>(null)

const fileViewer = useFileViewer()
const server = useServer()

/**
 * The file a link names on this machine, or null when the browser is to handle it.
 *
 * The app is served over loopback HTTP, so an absolute path — what a reply
 * writes when it links the plan it left in the artifacts tree — is a path on the
 * app's own origin. Left to the browser, the click asked the static server for
 * that path, the server answered with the app shell, and the studio reopened on
 * its first conversation. Such a path names a file here, not a page, so it is
 * opened in the file view; a relative link is a file in the open project too,
 * since nothing in the app's own tree is addressed by one.
 *
 * `file://` is the other shape a local path is written in, and `~/…` — how a
 * reply names the artifacts tree most often — is read by the main process,
 * which is the one that knows where home is.
 *
 * Every other scheme — and a protocol-relative URL — belongs to the network and
 * is left alone, as is a bare `#fragment`, which has nowhere to go in a message.
 */
function localFile(href: string): string | null {
  // A fragment or query belongs to the destination, not to the file's name.
  const link = href.trim().split(/[?#]/)[0]
  if (!link) return null
  if (/^file:/i.test(link)) {
    try {
      return decodePath(new URL(link).pathname)
    } catch {
      return null
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("//")) return null
  return decodePath(link)
}

/**
 * A click inside the rendered markdown: an image enlarges, a linked conversation
 * opens in the thread's place, a linked local file opens in the read-only file
 * view, and everything else — a URL, a mail link — keeps the browser's own
 * click, so the main process can hand it to the OS browser as it always has.
 */
function onClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  if (!target) return
  if (target.tagName === "IMG") {
    onImageClick(event)
    return
  }
  const anchor = target.closest("a")
  if (!anchor) return
  const href = anchor.getAttribute("href") ?? ""
  const session = sessionFromHref(href)
  if (session) {
    // The reader asked for another conversation, which is a view change rather
    // than a page load; the address bar follows so a reload comes back to it.
    event.preventDefault()
    void useApp().openSessionByID(session)
    return
  }
  const path = localFile(href)
  if (!path) return
  event.preventDefault()
  void fileViewer.open(server.directory.value, path)
}

/**
 * Rendered HTML for the block.
 *
 * The renderer itself — its extensions, its sanitizer, its memo — belongs to the
 * app rather than to this component: `marked`'s configuration is global, and
 * `<script setup>` runs per instance, so registering it here made every block of
 * a conversation extend the registry the next block was tokenized against. See
 * `utils/markdown`.
 */
const html = computed(() => renderMarkdown(props.text ?? ""))

/** Fence names that mean "no highlighting", which is what an unlabelled block means too. */
const PLAIN_LANGUAGES = new Set(["plaintext", "text", "txt"])

/** The language a fenced block named, when it is one highlight.js actually has. */
function blockLanguage(block: HTMLElement): string | null {
  const match = /(?:^|\s)(?:language|lang)-([\w+#-]+)/.exec(block.className)
  if (!match) return null
  const language = match[1].toLowerCase()
  if (PLAIN_LANGUAGES.has(language)) return null
  return hljs.getLanguage(language) ? language : null
}

/**
 * Highlight the code blocks whose fence names a language we know.
 *
 * An unlabelled block gives highlight.js nothing to go on, so it guesses — and a
 * git log, a directory listing or a table comes back coloured like a program.
 * The same goes for a name it has never heard of (`mermaid`, `pronunciation`).
 * Anything the fence does not label is left exactly as written.
 */
function highlight() {
  if (!root.value) return
  root.value.querySelectorAll<HTMLElement>("pre code").forEach((block) => {
    if (!blockLanguage(block)) return
    try {
      hljs.highlightElement(block)
    } catch {
      /* unsupported language */
    }
  })
}

/** Wrap each code block with a hover copy icon button. */
const COPY_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>'
const CHECK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'

function decorateCode() {
  if (!root.value) return
  root.value.querySelectorAll<HTMLPreElement>("pre").forEach((pre) => {
    const code = pre.querySelector("code")
    if (!code || pre.previousElementSibling?.classList.contains("code-block")) return
    // Mermaid blocks are rendered to diagrams separately.
    if (code.classList.contains("language-mermaid") || code.classList.contains("lang-mermaid")) return
    // Pronunciation blocks are rendered as interactive audio widgets.
    if (isPronunciation(code)) return

    const wrapper = document.createElement("div")
    wrapper.className = "code-block"
    pre.parentNode?.insertBefore(wrapper, pre)
    wrapper.appendChild(pre)

    const button = document.createElement("button")
    button.type = "button"
    button.className = "code-copy"
    button.title = "Copy code"
    button.setAttribute("aria-label", "Copy code")
    button.innerHTML = COPY_ICON
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code.textContent ?? "")
        button.innerHTML = CHECK_ICON
        button.classList.add("copied")
        setTimeout(() => {
          button.innerHTML = COPY_ICON
          button.classList.remove("copied")
        }, 1500)
      } catch {
        /* clipboard unavailable */
      }
    })
    wrapper.appendChild(button)
  })
}

/**
 * Wrap each table in a scroller of its own.
 *
 * A table is the one block a reply cannot re-flow: it is read down a column, so
 * a column squeezed below its widest word does not arrive as a tighter table but
 * as a broken one — `Diodes` as `Diod` and `es`, `0.22` as `0.2` and `2`. Only a
 * table whose words cannot be wrapped any narrower is allowed to scroll, under
 * the wrapper's own bar; every other one wraps between its words, as the
 * column's width requires.
 */
function decorateTables() {
  if (!root.value) return
  root.value.querySelectorAll<HTMLTableElement>("table").forEach((table) => {
    if (table.parentElement?.classList.contains("table-wrap")) return
    const wrapper = document.createElement("div")
    wrapper.className = "table-wrap"
    table.parentNode?.insertBefore(wrapper, table)
    wrapper.appendChild(table)
  })
}

/**
 * The position just past a code block's last character, ignoring the newline that
 * closes its final line (the one marked appends to every fenced block).
 */
function codeTextEnd(code: Element): { node: Text; offset: number } | null {
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
  let last: Text | null = null
  for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node as Text
  if (!last) return null
  let offset = last.data.length
  while (offset > 0 && last.data[offset - 1] === "\n") offset--
  return { node: last, offset }
}

/**
 * Take a code block's trailing newline — and the copy button the browser sweeps
 * along with it — back out of the selection.
 *
 * A triple click on a block's last line selects through to the start of the next
 * block, so what the reader picked up carried a newline nobody selected: pasting
 * a command ran it and then left an empty line. The copy button sits after the
 * `<code>` in the DOM, so it fell inside the range too, and anything that renders
 * rich content turned it into an object placeholder.
 *
 * Pulling the range's end back to the code's own last character fixes the
 * clipboard and the X11 primary selection (what a middle click pastes) at once,
 * and leaves both clipboard flavours correct — overriding `clipboardData` would
 * have to give up the HTML one. Only a newline leaves the visible selection,
 * which is invisible.
 *
 * A selection that reaches past the block for any other reason is left as the
 * reader made it: the text between the code and wherever they stopped has to be
 * blank for this to be the browser's overreach rather than their choice.
 */
function trimCodeSelection() {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const start =
    range.startContainer.nodeType === 1 ? (range.startContainer as Element) : range.startContainer.parentElement
  const code = start?.closest("pre code")
  if (!code) return
  const end = codeTextEnd(code)
  if (!end || range.comparePoint(end.node, end.offset) > 0) return
  const gap = document.createRange()
  gap.setStart(end.node, end.offset)
  gap.setEnd(range.endContainer, range.endOffset)
  if (gap.toString().trim()) return
  const trimmed = document.createRange()
  trimmed.setStart(range.startContainer, range.startOffset)
  trimmed.setEnd(end.node, end.offset)
  selection.removeAllRanges()
  selection.addRange(trimmed)
}

/* ---------------------------------- Images --------------------------------- */

/**
 * An image a reply names by path, read through the desktop bridge.
 *
 * The thread fetches its images from the app's own origin, which serves the UI
 * and nothing else: `/home/laci/.local/share/opencode/artifacts/…` is a path
 * that does not exist there, so a reply pointing at one drew a broken-image
 * glyph with its alt text beside it. The renderer cannot read a filesystem path
 * either, but the main process can, so the path is handed over and comes back as
 * a data URL — the same shape an attachment from a tool call arrives in.
 *
 * The HTML is replaced wholesale on every update, so what has been read is kept
 * by path: a screenshot costs one read however often the message re-renders. A
 * read that fails is kept too, with the reason the main process gave, because a
 * picture that cannot be drawn is the one thing a reply may name that the thread
 * had no words for: the browser drew its own glyph beside the alt text and said
 * nothing about the path, so a reply that misspells a filename and a studio that
 * cannot show a picture looked exactly alike.
 */
const localImages = new Map<string, string>()
const missingImages = new Map<string, string>()
const readingImages = new Set<string>()

/** How long a failed read waits before it is tried once more. */
const IMAGE_RETRY_MS = 1500

/** Percent-decoding that leaves a malformed sequence as it was written. */
function decodePath(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * A path resolved against the directory a markdown document lives in.
 *
 * A document's own pictures are written beside it — `![…](figure.png)` or
 * `![…](../shared/figure.png)` — which is relative to the document and not to
 * the app's origin. The renderer never fetches such a path itself; it hands the
 * resolved path to the same main-process read an absolute one takes.
 */
function resolveAgainst(baseDir: string, relative: string): string {
  const separator = baseDir.includes("\\") && !baseDir.includes("/") ? "\\" : "/"
  const root = baseDir.replace(/[\\/]+$/, "")
  const stack: string[] = []
  for (const part of `${root}${separator}${relative}`.split(/[\\/]+/)) {
    if (!part || part === ".") continue
    if (part === "..") {
      stack.pop()
      continue
    }
    stack.push(part)
  }
  return `${root.startsWith("/") ? "/" : ""}${stack.join(separator)}`
}

/**
 * The filesystem path an image source names, or null when the browser is to
 * fetch it itself.
 *
 * A scheme or a protocol-relative URL belongs to the browser; an absolute path,
 * or one anchored at home with `~`, names a file this machine holds. The tilde
 * is handed over as written — the main process is the one that knows where home
 * is. A relative path names a file only when the markdown came from a document
 * on disk, which hands over the directory the picture sits beside.
 */
function localImagePath(source: string | null): string | null {
  if (!source) return null
  const value = source.trim()
  if (value === "~" || value.startsWith("~/")) return decodePath(value)
  if (value.startsWith("file://")) {
    const path = value.slice("file://".length)
    return path.startsWith("/") ? decodePath(path) : null
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) return null
  if (value.startsWith("/") || value.startsWith("\\")) return decodePath(value)
  if (!props.baseDir) return null
  const relative = value.split(/[?#]/)[0]
  if (!relative) return null
  return resolveAgainst(props.baseDir, decodePath(relative))
}

/** The picture frame, struck through: what is drawn where a picture cannot be. */
const BROKEN_IMAGE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="m3 3 18 18"/></svg>'

/**
 * A picture that cannot be drawn, drawn as what is wrong with it.
 *
 * The card stands where the picture would have been — same place, same width —
 * and says three things: the file's name, the reason the main process gave, and
 * the path as the reply wrote it. The path is the part that makes it fixable, so
 * it is spelled out in full rather than shortened to the name a tooltip would
 * hold: what a wrong path needs is to be read and corrected, and the reader is
 * usually the one who asked for the picture.
 *
 * The image itself stays in the document, hidden, so a read that lands later can
 * put it back: the card is drawn beside it rather than in its place.
 */
function missingImage(image: HTMLImageElement, source: string, reason: string) {
  const shown = source.split(/[?#]/)[0]
  const name = shown.slice(shown.lastIndexOf("/") + 1) || image.alt || shown || "image"
  const previous = image.nextElementSibling
  if (previous?.classList.contains("md-image-missing")) previous.remove()

  const card = document.createElement("span")
  card.className = "md-image-missing"
  // The alt text is the reply's own words for the picture, which is often what
  // names it better than the filename does — worth having on hover, never worth
  // a third line on a card that is already saying the file is missing.
  card.title = image.alt && image.alt !== name ? `${shown}\n${image.alt}` : shown
  card.innerHTML = BROKEN_IMAGE_ICON

  const text = document.createElement("span")
  text.className = "md-image-missing-text"
  const head = document.createElement("span")
  head.className = "md-image-missing-head"
  const nameEl = document.createElement("span")
  nameEl.className = "md-image-missing-name"
  nameEl.textContent = name
  const reasonEl = document.createElement("span")
  reasonEl.className = "md-image-missing-reason"
  reasonEl.textContent = reason
  head.append(nameEl, reasonEl)
  const pathEl = document.createElement("span")
  pathEl.className = "md-image-missing-path"
  pathEl.textContent = shown || source
  text.append(head, pathEl)

  card.append(text)
  image.hidden = true
  image.after(card)
}

/** A picture the browser fetches itself, watched for a failure of its own. */
function watchLoadFailure(image: HTMLImageElement) {
  if (image.dataset.imageWatched === "true") return
  image.dataset.imageWatched = "true"
  image.addEventListener("error", () => {
    missingImage(image, image.getAttribute("src") ?? image.alt, "Could not be loaded")
  })
}

/**
 * One read of a local picture, and one retry of it.
 *
 * A reply is drawn while it streams, so its text can name a file a moment before
 * the turn has written it; the retry is what keeps that from leaving a card
 * behind. The second failure is the answer, and is remembered so that a
 * re-render — a new message arriving in the same conversation, say — does not
 * ask the main process for the same absent file again.
 */
function readImage(path: string, attempt = 0) {
  const bridge = desktopBridge()
  // A renderer hot-reloaded ahead of the preload it was built against has no
  // `image` yet; a plain browser has no bridge at all.
  if (!bridge?.files?.image) return
  readingImages.add(path)
  void bridge.files
    .image(path)
    .then((result) => {
      readingImages.delete(path)
      if (result.ok && result.dataUrl) {
        localImages.set(path, result.dataUrl)
        missingImages.delete(path)
        // The element that asked may already have been replaced by a newer
        // render, so the whole document is swept again with the path cached.
        resolveImages()
        return
      }
      missingImages.set(path, result.error ?? "Could not be read")
      resolveImages()
      if (attempt > 0) return
      window.setTimeout(() => {
        if (!localImages.has(path)) readImage(path, 1)
      }, IMAGE_RETRY_MS)
    })
    .catch(() => readingImages.delete(path))
}

/**
 * Draw every picture the thread can, and say what is wrong with the ones it
 * cannot.
 *
 * A local path is never left to the browser: the app's origin holds no such
 * file, and the static server answers one with the app shell — a broken image
 * with a 200 behind it, which is a puzzle rather than an error. The source is
 * taken off the element until the bytes are here, so an image waiting on a read
 * draws nothing at all instead of a glyph.
 */
function resolveImages() {
  const bridge = desktopBridge()
  if (!root.value) return
  for (const image of root.value.querySelectorAll<HTMLImageElement>("img")) {
    // A path, once recognized, stays recognized even after its source is taken
    // away — and a data URL that arrived from a read is not one.
    const path = image.dataset.imagePath ?? localImagePath(image.getAttribute("src"))
    if (!path) {
      watchLoadFailure(image)
      continue
    }
    image.dataset.imagePath = path
    const cached = localImages.get(path)
    if (cached) {
      if (image.getAttribute("src") !== cached) image.src = cached
      image.hidden = false
      const card = image.nextElementSibling
      if (card?.classList.contains("md-image-missing")) card.remove()
      continue
    }
    const failed = missingImages.get(path)
    if (failed) {
      missingImage(image, path, failed)
      continue
    }
    if (!bridge?.files?.image) {
      missingImage(image, path, "The desktop app is needed to read this file")
      continue
    }
    if (image.getAttribute("src") !== null) image.removeAttribute("src")
    if (readingImages.has(path)) continue
    readImage(path)
  }
}

/**
 * Tell a file link from a web one on hover.
 *
 * A path does not look like something that opens inside the app rather than in
 * the browser, so the local ones say so. The title is only a hint: the click is
 * what decides, and it re-reads the href rather than trusting this.
 */
function decorateLinks() {
  if (!root.value) return
  for (const anchor of root.value.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    if (!localFile(anchor.getAttribute("href") ?? "")) continue
    anchor.title ||= "Open in the studio"
  }
}

/* ---------------------------------- Mermaid --------------------------------- */

let mermaidPromise: Promise<typeof import("mermaid").default> | null = null

async function getMermaid() {
  mermaidPromise ??= import("mermaid").then((mod) => mod.default)
  const mermaid = await mermaidPromise
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: document.documentElement.dataset.theme === "dark" ? "dark" : "default",
  })
  return mermaid
}

let renderToken = 0
async function renderMermaid() {
  // While a message is still streaming, mermaid source is incomplete; show the
  // code block and render once the message is done.
  if (props.streaming || !root.value) return
  const nodes = Array.from(root.value.querySelectorAll<HTMLElement>("pre > code.language-mermaid, pre > code.lang-mermaid"))
  if (nodes.length === 0) return
  const token = ++renderToken
  try {
    const mermaid = await getMermaid()
    for (const node of nodes) {
      if (token !== renderToken) return
      const pre = node.closest("pre")
      if (!pre) continue
      const source = node.textContent ?? ""
      try {
        const { svg } = await mermaid.render(`mermaid-${token}-${Math.random().toString(36).slice(2)}`, source)
        const container = document.createElement("div")
        container.className = "mermaid-diagram"
        container.innerHTML = svg
        pre.replaceWith(container)
      } catch {
        // Invalid/incomplete diagram: leave the highlighted code visible.
        pre.dataset.mermaidError = "true"
      }
    }
  } catch {
    /* mermaid failed to load */
  }
}

/* ------------------------------- Pronunciation ------------------------------ */

const PRONUNCIATION_SELECTOR = "pre > code.language-pronunciation, pre > code.lang-pronunciation"

function isPronunciation(code: Element) {
  return code.classList.contains("language-pronunciation") || code.classList.contains("lang-pronunciation")
}

// Each widget is a real Vue app mounted into the rendered markdown. The markdown
// HTML is replaced wholesale on every update, so widgets whose host detached are
// unmounted and rebuilt below.
let pronunciationApps: Array<{ app: VueApp; host: HTMLElement }> = []

// Set when a streaming response finishes; the next widget built from a *complete*
// (parseable) block auto-plays once. A response often finishes while its fenced
// block is still truncated, so this stays armed until a block actually parses.
// Ordinary re-renders (old messages, session loads) leave it false so history is
// never replayed.
let autoplayPending = false

function prunePronunciation() {
  pronunciationApps = pronunciationApps.filter(({ app, host }) => {
    if (host.isConnected) return true
    app.unmount()
    return false
  })
}

function renderPronunciation() {
  prunePronunciation()
  // While a message streams the block may be incomplete; show the code and wait.
  if (props.streaming || !root.value) return
  // A reply that finishes streaming arms the one auto-play; a block drawn outside
  // a reply — the reasoning — never starts on its own, since a fence the model is
  // only weighing up is not a thing the reader asked to hear.
  const autoplay = autoplayPending && props.autoplay !== false
  let autoplayed = false
  for (const node of root.value.querySelectorAll<HTMLElement>(PRONUNCIATION_SELECTOR)) {
    const pre = node.closest("pre")
    if (!pre) continue
    const source = node.textContent ?? ""
    const playable = parsePronunciation(source).length > 0
    const host = document.createElement("div")
    host.className = "pronunciation-host"
    const app = createApp(PronunciationBlock, { text: source, autoplay: autoplay && playable })
    app.mount(host)
    pre.replaceWith(host)
    pronunciationApps.push({ app, host })
    if (autoplay && playable) autoplayed = true
  }
  // Only disarm once a complete block has actually been handed the flag, so a
  // truncated block at completion does not consume it.
  if (autoplayed) autoplayPending = false
}

function renderAll() {
  highlight()
  decorateCode()
  decorateTables()
  decorateLinks()
  resolveImages()
  void renderMermaid()
  renderPronunciation()
}

onMounted(renderAll)
onBeforeUnmount(() => {
  for (const { app } of pronunciationApps) app.unmount()
  pronunciationApps = []
})
// One watcher over both sources so a response that finishes and settles its
// final text in the same tick still sets `autoplayPending` before the widget is
// built.
watch([html, () => props.streaming, () => props.baseDir], ([, streaming], [, prevStreaming]) => {
  if (prevStreaming === true && streaming === false) autoplayPending = true
  requestAnimationFrame(renderAll)
})
</script>

<template>
  <div ref="root" class="markdown" v-html="html" @click="onClick" @copy="trimCodeSelection" @mouseup="trimCodeSelection"></div>
</template>