<script setup lang="ts">
import "katex/dist/katex.min.css"
import { computed, createApp, onBeforeUnmount, onMounted, ref, watch, type App as VueApp } from "vue"
import { marked, type TokenizerAndRendererExtension } from "marked"
import DOMPurify from "dompurify"
import { openImage } from "@/stores/lightbox"
import { useFileViewer } from "@/stores/fileViewer"
import { useApp } from "@/stores/app"
import { useServer } from "@/stores/server"
import { desktopBridge } from "@/api/desktop"
import hljs from "highlight.js/lib/common"
import { MESSAGE_ID_HEADER, SESSION_ID, codeSpanLink, messageIdLink, sessionFromHref, sessionLink } from "@/utils/linkify"
import { mathExtensions } from "@/utils/math"
import PronunciationBlock from "./PronunciationBlock.vue"
import { parsePronunciation } from "@/utils/pronunciation"

const props = defineProps<{ text: string; streaming?: boolean; autoplay?: boolean }>()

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
 * `file://` is the other shape a local path is written in. Every other scheme —
 * and a protocol-relative URL — belongs to the network and is left alone, as is
 * a bare `#fragment`, which has nowhere to go in a message.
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

marked.setOptions({ gfm: true, breaks: true })

/**
 * An identifier in a reply, linked, as a marked inline extension.
 *
 * GFM links a URL and leaves everything else as the words it is written with,
 * and a reply is the one place the plain-text `linkify` never reaches. Marked is
 * where the rest of them belong, because the link is made while the markdown is
 * tokenized: an identifier inside a code span or a fenced block stays code. A
 * URL there is the exception, handled by the code-span renderer below.
 *
 * `pattern` is the same one `linkify` matches, asked about one position at a
 * time, which is all a tokenizer is ever handed; `start` is what keeps the scan
 * from walking a paragraph character by character to find it.
 */
function linkExtension(
  name: string,
  pattern: RegExp,
  link: (match: string) => string,
): TokenizerAndRendererExtension {
  const at = new RegExp(`^${pattern.source}`, pattern.flags.replace("g", ""))
  return {
    name,
    level: "inline",
    start(src) {
      const index = src.search(pattern)
      return index < 0 ? undefined : index
    },
    tokenizer(src) {
      const match = at.exec(src)
      if (!match) return undefined
      return { type: name, raw: match[0], text: match[0] }
    },
    renderer(token) {
      return link(token.text)
    },
  }
}

marked.use({
  // A formula is claimed here too, before a `$` in the prose is taken for money.
  extensions: [
    ...mathExtensions(),
    linkExtension("messageId", MESSAGE_ID_HEADER, messageIdLink),
    linkExtension("sessionId", SESSION_ID, sessionLink),
  ],
  renderer: {
    /**
     * A reply writes its links in backticks to keep the sentence's punctuation
     * out of them, which leaves a URL reading as a grey chip that does nothing
     * when clicked. A span that is exactly a URL is a destination, so it renders
     * as the link it would have been bare; anything else in backticks — a
     * command, a path — is code, and `false` hands it to marked's own renderer.
     */
    codespan({ text }) {
      return codeSpanLink(text) ?? false
    },
  },
})

/**
 * DOMPurify's default scheme list, with `file:` added.
 *
 * A reply may name a local picture as `file:///home/…`, and the default policy
 * drops the `src` as an unknown scheme before the thread can resolve it. The
 * thread hands such a source to the main process and shows the returned data
 * URL, so the renderer never loads a `file:` URL itself; this only lets the
 * path through to be recognized.
 */
const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

/**
 * Rendered HTML, by the markdown that produced it.
 *
 * Opening a conversation builds every one of its rows again, so a block read a
 * second time is parsed and sanitized again — and the reasoning of a long turn
 * is tens of kilobytes through marked and DOMPurify, which is the most
 * expensive thing the thread does. Neither depends on anything but the text, so
 * the answer is remembered: returning to a conversation, or a block redrawn
 * after an edit above it, costs a lookup instead of a parse.
 *
 * Bounded in both count and size, oldest entry first out, because a rendered
 * block is larger than the markdown it came from and a long conversation read
 * in full must not leave the whole of itself behind. What is evicted is what the
 * reader stopped drawing a while ago.
 */
const rendered = new Map<string, string>()
const RENDERED_MAX_ENTRIES = 300
const RENDERED_MAX_CHARS = 8_000_000
let renderedChars = 0

function remember(text: string, out: string): string {
  rendered.set(text, out)
  renderedChars += out.length
  while (rendered.size > RENDERED_MAX_ENTRIES || renderedChars > RENDERED_MAX_CHARS) {
    const oldest = rendered.keys().next()
    if (oldest.done) break
    renderedChars -= rendered.get(oldest.value)?.length ?? 0
    rendered.delete(oldest.value)
  }
  return out
}

const html = computed(() => {
  const text = props.text ?? ""
  const cached = rendered.get(text)
  if (cached !== undefined) {
    // Re-inserted, so the one being drawn is the last to be evicted.
    rendered.delete(text)
    rendered.set(text, cached)
    return cached
  }
  return remember(
    text,
    DOMPurify.sanitize(marked.parse(text, { async: false }) as string, {
      ADD_ATTR: ["target", "rel"],
      ALLOWED_URI_REGEXP: ALLOWED_URI,
    }),
  )
})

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

/* ------------------------------ Local images ------------------------------- */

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
 * by path: a screenshot costs one read however often the message re-renders.
 */
const localImages = new Map<string, string>()
const readingImages = new Set<string>()

/** Percent-decoding that leaves a malformed sequence as it was written. */
function decodePath(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * The filesystem path an image source names, or null when the browser is to
 * fetch it itself.
 *
 * A scheme, a protocol-relative URL or a relative path belongs to the browser;
 * only an absolute path, or one anchored at home with `~`, names a file this
 * machine holds. The tilde is handed over as written — the main process is the
 * one that knows where home is.
 */
function localImagePath(source: string | null): string | null {
  if (!source) return null
  if (source === "~" || source.startsWith("~/")) return decodePath(source)
  if (source.startsWith("file://")) {
    const path = source.slice("file://".length)
    return path.startsWith("/") ? decodePath(path) : null
  }
  if (!source.startsWith("/") || source.startsWith("//")) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(source)) return null
  return decodePath(source)
}

function resolveLocalImages() {
  const bridge = desktopBridge()
  // A renderer hot-reloaded ahead of the preload it was built against has no
  // `image` yet; a plain browser has no bridge at all.
  if (!root.value || !bridge?.files?.image) return
  for (const image of root.value.querySelectorAll<HTMLImageElement>("img")) {
    const path = localImagePath(image.getAttribute("src"))
    if (!path) continue
    const cached = localImages.get(path)
    if (cached) {
      if (image.getAttribute("src") !== cached) image.src = cached
      continue
    }
    if (readingImages.has(path)) continue
    readingImages.add(path)
    void bridge.files
      .image(path)
      .then((result) => {
        readingImages.delete(path)
        if (!result.ok || !result.dataUrl) return
        localImages.set(path, result.dataUrl)
        // The element that asked may already have been replaced by a newer
        // render, so the whole document is swept again with the path cached.
        resolveLocalImages()
      })
      .catch(() => readingImages.delete(path))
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
  resolveLocalImages()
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
watch([html, () => props.streaming], ([, streaming], [, prevStreaming]) => {
  if (prevStreaming === true && streaming === false) autoplayPending = true
  requestAnimationFrame(renderAll)
})
</script>

<template>
  <div ref="root" class="markdown" v-html="html" @click="onClick" @copy="trimCodeSelection" @mouseup="trimCodeSelection"></div>
</template>