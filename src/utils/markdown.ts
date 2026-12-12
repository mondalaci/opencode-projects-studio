/**
 * A block of markdown, rendered to HTML the way the thread draws it.
 *
 * The renderer is configured here, once for the whole app, because the
 * configuration is global: `marked` keeps one extension registry, and every
 * `use` appends to it. This lived in `Markdown.vue`'s `<script setup>`, which
 * runs per component instance rather than per module, so a conversation of a
 * thousand blocks registered the math and identifier extensions a thousand
 * times. Each block then asked every registered extension whether a token starts
 * at every position it walked: the extensions a block was tokenized against grew
 * with the conversation, which made drawing a long one quadratic, and the cost
 * of opening it in full view (hundreds of tool calls' reasoning, each a block of
 * its own) that much worse.
 *
 * The memo belongs here for the same reason it has to be shared to be worth
 * anything: opening a conversation builds every one of its rows again, so a
 * block read a second time is parsed and sanitized again unless the answer is
 * kept somewhere that outlives the component.
 */

import { Marked, type TokenizerAndRendererExtension } from "marked"
import DOMPurify from "dompurify"
import { FILE_PATH, MESSAGE_ID_HEADER, SESSION_ID, codeSpanLink, fileLink, messageIdLink, sessionLink } from "./linkify"
import { mathExtensions } from "./math"
import { chipExtensions } from "./chip"

/**
 * An identifier in a reply, linked, as a marked inline extension.
 *
 * GFM links a URL and leaves everything else as the words it is written with,
 * and a reply is the one place the plain-text `linkify` never reaches. Marked is
 * where the rest of them belong, because the link is made while the markdown is
 * tokenized: an identifier inside a code span or a fenced block stays code. A
 * URL or a path there is the exception, handled by the code-span renderer below.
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

const renderer = new Marked({ gfm: true, breaks: true })
renderer.use({
  // A formula is claimed here too, before a `$` in the prose is taken for money,
  // and a chip before its braces are read as anything else.
  extensions: [
    ...mathExtensions(),
    ...chipExtensions(),
    linkExtension("messageId", MESSAGE_ID_HEADER, messageIdLink),
    linkExtension("sessionId", SESSION_ID, sessionLink),
    linkExtension("filePath", FILE_PATH, fileLink),
  ],
  renderer: {
    /**
     * A reply writes its links in backticks to keep the sentence's punctuation
     * out of them, which leaves a URL reading as a grey chip that does nothing
     * when clicked. A span that is exactly a URL — or a path to a local file —
     * is a destination, so it renders as the link it would have been bare;
     * anything else in backticks (a command, a path with words around it) is
     * code, and `false` hands it to marked's own renderer.
     */
    codespan({ text }) {
      return codeSpanLink(text) ?? false
    },
  },
})

/**
 * Rendered HTML, by the markdown that produced it.
 *
 * Bounded in both count and size, oldest entry first out, because a rendered
 * block is larger than the markdown it came from and a long conversation read
 * in full must not leave the whole of itself behind. What is evicted is what the
 * reader stopped drawing a while ago.
 *
 * The size is the bound that matters — it is the memory the blocks hold — and the
 * count is only there so a flood of one-line blocks cannot cost more in entries
 * than their HTML is worth. It has to be well above what a long conversation
 * draws, or the memo misses on exactly the conversation it was added for: a full
 * view of a thousand-block turn is a thousand entries, and at a few hundred the
 * whole of it was evicted before the reader toggled the view back again.
 */
const rendered = new Map<string, string>()
const RENDERED_MAX_ENTRIES = 4096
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

/** A block of markdown as sanitized HTML. */
export function renderMarkdown(text: string): string {
  const cached = rendered.get(text)
  if (cached !== undefined) {
    // Re-inserted, so the one being drawn is the last to be evicted.
    rendered.delete(text)
    rendered.set(text, cached)
    return cached
  }
  const html = renderer.parse(text, { async: false }) as string
  return remember(
    text,
    DOMPurify.sanitize(html, {
      ADD_ATTR: ["target", "rel"],
      ALLOWED_URI_REGEXP: ALLOWED_URI,
    }),
  )
}
