/**
 * The links the chat makes out of plain text.
 *
 * A reader's own message is drawn verbatim — it never goes through the markdown
 * renderer a reply does — so a URL typed into a prompt came out as plain text,
 * and the same went for the reasoning window. This escapes the text and wraps
 * the four identifiers in it that are worth a click: a URL, which GFM
 * autolinks; a `Message-ID:` header, which is not a URL at all but is read like
 * one here; a session id, which opens the conversation it names; and a path to a
 * file on this machine, which opens in the file view.
 *
 * The exception is anything that is deliberately code: a fenced block, a tool
 * call's input and output, a file's contents. An identifier there is part of what
 * is being shown, not a destination to offer, so those paths do not come here.
 */

/** The Gmail account a Message-ID opens in. */
const GMAIL_ACCOUNT = 0

/**
 * The parameter a session id travels in.
 *
 * The studio is the chat itself now, and it already reads its first
 * conversation from `?session=` in its own address, so a link to a conversation
 * is a link to the app's own page with that parameter on it. It stays relative:
 * the app is served from a loopback port picked at launch, which no link
 * written in advance can name.
 */
const SESSION_PARAM = "session"

/**
 * A mail header's identifier: the `Message-ID:` label together with the
 * `id@domain` it carries in angle brackets.
 *
 * The label is what tells an identifier from an address that merely stands in
 * brackets — `<laci@monda.hu>` is a person, not a message — so it is part of what
 * is matched, and part of the link: what a reader takes out of the chat is the
 * header as it was written.
 */
export const MESSAGE_ID_HEADER = /Message-ID:[ \t]*<([^<>\s]+@[^<>\s]+)>/i

/**
 * A session id: the `ses_` opencode prefixes an identifier with, and the
 * alphanumeric run behind it. The run is 26 characters in the ids written now
 * and 32 in the older ones; the floor is only there so that the bare word `ses_`
 * cannot be one.
 */
export const SESSION_ID = /\bses_[A-Za-z0-9]{16,}/

/** A session id that is the whole string, which is what a link parameter holds. */
const SESSION_ID_WHOLE = /^ses_[A-Za-z0-9]{16,}$/

/**
 * The characters a directory or file name is made of here.
 *
 * Deliberately narrow: a path in prose is followed by punctuation as often as
 * not (`…/HANDOFF.md.` ends a sentence), and a name that cannot hold a space,
 * a quote or a bracket gives the match a place to stop. `-` closes the class so
 * it is the character it looks like.
 */
const NAME_CHAR = String.raw`[\w.@+~-]`

/** The final segment of a path: a name with a file extension. */
const FILE_NAME = `${NAME_CHAR}+\\.[A-Za-z][A-Za-z0-9]{0,7}`

/** One directory level, which may hold dots of its own (`.local`, `2026-12-08`). */
const DIRECTORY = `${NAME_CHAR}+\\/`

/**
 * A path on this machine that ends in a file name.
 *
 * The trailing name with an extension is what tells a document from an address:
 * `/api/location` is something the server answers, `/home/laci/plan.md` is a
 * file the file view can open, and only the second one is a destination. A
 * directory is not one either — the view refuses it — which is why the final
 * segment has to carry a name, not just a slash.
 *
 * A leading `~` is home, which the main process expands; `file://` is the other
 * shape a local path is written in. The lookbehind keeps a match from starting
 * mid-path (`and/or.md`) or inside a URL (`https://x/a/b.png`), where the path
 * is part of something that is already a link of its own.
 *
 * Declared before the combined pattern below, which is built from it.
 */
const FILE_PATH_SOURCE = `(?:~|file:\\/\\/)?\\/(?:${DIRECTORY})*${FILE_NAME}`

export const FILE_PATH = new RegExp(`(?<![\\w/.~:-])${FILE_PATH_SOURCE}(?![\\w])`, "g")

/** A path and nothing else: what a code span has to hold to be one. */
const BARE_FILE_PATH = new RegExp(`^${FILE_PATH_SOURCE}$`)

/**
 * What becomes a link: a URL — the forms GFM autolinks, an explicit scheme or
 * the `www.` a reader knows — a Message-ID header, a session id, or a path to a
 * local file. Each carries its own pattern, so the four cannot drift apart from
 * the ones the marker on a reply is built out of.
 */
const TOKEN_PATTERN = new RegExp(
  [
    `(?<url>\\b(?:https?://|www\\.)[^\\s<>]+)`,
    `(?<header>${MESSAGE_ID_HEADER.source})`,
    `(?<session>${SESSION_ID.source})`,
    `(?<path>(?<![\\w/.~:-])${FILE_PATH_SOURCE}(?![\\w]))`,
  ].join("|"),
  "gi",
)

/** Punctuation that closes *around* a URL rather than belonging to it. */
const TRAILING_PUNCTUATION = ".,;:!?\"'"

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ESCAPES[character])
}

/**
 * Where a match stops being the URL and starts being the sentence around it.
 *
 * A regex cannot tell `(see http://x)` from `http://x_(y)`, so the trailing run
 * of punctuation is given back — except a bracket or a paren that the URL itself
 * opened, which is what a Wikipedia-style path ends with.
 */
function urlEnd(match: string): number {
  let end = match.length
  while (end > 0) {
    const last = match[end - 1]
    if (TRAILING_PUNCTUATION.includes(last)) {
      end--
      continue
    }
    if (last === ")" || last === "]") {
      const opener = last === ")" ? "(" : "["
      const body = match.slice(0, end)
      if (body.split(last).length > body.split(opener).length) {
        end--
        continue
      }
    }
    break
  }
  return end
}

/**
 * A Message-ID header as the link that reads it.
 *
 * The identifier is the one Gmail indexes a mail under, so the link is a search
 * for it, and `in:anywhere` reaches an archived thread as well — the same query,
 * in the same shape, that the Gmail extension falls back to when a notification
 * has no thread copy to open. The angle brackets belong to the header's syntax
 * rather than to the identifier, so the search drops them while the link keeps
 * the header reading as it was written.
 */
export function messageIdLink(header: string): string {
  const id = MESSAGE_ID_HEADER.exec(header)?.[1]
  if (!id) return escapeHtml(header)
  const search = encodeURIComponent(`rfc822msgid:${id} in:anywhere`)
  const href = `https://mail.google.com/mail/u/${GMAIL_ACCOUNT}/#search/${search}`
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(header)}</a>`
}

/** A URL as the link that reads it: the `www.` form gets the scheme it left implicit. */
function urlLink(url: string): string {
  const href = url.startsWith("www.") ? `http://${url}` : url
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(url)}</a>`
}

/** A URL and nothing else: what a code span has to hold to be one. */
const BARE_URL = /^(?:https?:\/\/|www\.)[^\s<>]+$/

/**
 * A local file as the link that opens it.
 *
 * The href is the path itself, which is what the renderer reads on a click and
 * hands to the main process — the page is served over loopback HTTP, so the
 * path is not something a browser could fetch. No `target`: a file opens in the
 * app's own window, in the file view, the way a linked conversation does.
 */
export function fileLink(path: string): string {
  return `<a href="${escapeHtml(path)}">${escapeHtml(path)}</a>`
}

/**
 * A code span that holds a URL — or a path — and nothing else, as the link it
 * should have been.
 *
 * Backticks around a URL or a path are how a reply keeps it whole in a sentence
 * — the full stop that follows stays out of it, and a long path does not break
 * — not a claim that the reader should study it as code. So a span that is
 * exactly one becomes a link, while a span with anything else in it (a command,
 * a path with words around it, a URL with a sentence after it) stays code, and a
 * fenced block always does.
 *
 * `null` says the span is code for real, which leaves the renderer its default.
 */
export function codeSpanLink(text: string): string | null {
  if (BARE_URL.test(text)) {
    const end = urlEnd(text)
    if (end === 0) return null
    return urlLink(text.slice(0, end)) + escapeHtml(text.slice(end))
  }
  if (BARE_FILE_PATH.test(text)) return fileLink(text)
  return null
}

/**
 * A session id as the link that opens it.
 *
 * The link is the app's own page with the conversation named in `?session=`,
 * because the studio is the client the reader is in. It deliberately opens in
 * this window rather than a new one: a conversation is a place in the app, not
 * a document elsewhere, and an external target would hand the address to the OS
 * browser, which has no bridge to the server behind the window.
 */
export function sessionLink(sessionId: string): string {
  const href = `?${SESSION_PARAM}=${encodeURIComponent(sessionId)}`
  return `<a href="${escapeHtml(href)}">${escapeHtml(sessionId)}</a>`
}

/**
 * The browser chat that used to open a conversation from a hostname of its own.
 *
 * It is gone, but mail and notes written while it ran still carry links in its
 * shape, so those are read as the conversation they name rather than sent to a
 * browser that has nothing to answer with.
 */
const LEGACY_WEB_CHAT_HOST = "chat.localhost"

/**
 * The conversation a link written by `sessionLink` names, or `null`.
 *
 * Read from the click rather than trusted from the markup, so a link that has
 * been edited, or any other `?session=` address in a message, still resolves to
 * the one conversation it can mean. Only the app's own page and the old browser
 * chat's qualify; the value has to look like an id at all, since an empty or
 * unrelated parameter is not a conversation to open.
 */
export function sessionFromHref(href: string): string | null {
  if (!href) return null
  let url: URL
  try {
    // A relative link — what `sessionLink` writes — is read against a base that
    // stands in for the app's own origin.
    url = new URL(href, "http://studio.invalid")
  } catch {
    return null
  }
  if (url.pathname !== "/") return null
  if (url.hostname !== "studio.invalid" && url.hostname !== LEGACY_WEB_CHAT_HOST) return null
  const id = url.searchParams.get(SESSION_PARAM)
  return id && SESSION_ID_WHOLE.test(id) ? id : null
}

/** The given plain text as HTML, with every identifier in it a link. */
export function linkify(text: string): string {
  let html = ""
  let cursor = 0
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    const start = match.index ?? 0
    const { url, header, session, path } = match.groups ?? {}
    // Where the link stops: a URL gives back the sentence's punctuation, while
    // the three identifiers are exactly as long as they are written.
    const end = start + (header?.length ?? session?.length ?? path?.length ?? (url ? urlEnd(url) : 0))
    if (end === start) continue
    const target = text.slice(start, end)
    const anchor = header
      ? messageIdLink(header)
      : session
        ? sessionLink(session)
        : path
          ? fileLink(path)
          : urlLink(target)
    html += escapeHtml(text.slice(cursor, start)) + anchor
    cursor = end
  }
  return html + escapeHtml(text.slice(cursor))
}
