<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { ArrowUp, Images, Paperclip, Square, TriangleAlert } from "lucide-vue-next"
import SlashMenu from "./SlashMenu.vue"
import ShortcutBadge from "./ShortcutBadge.vue"
import AppTooltip from "./AppTooltip.vue"
import ModelSelector from "./ModelSelector.vue"
import VariantSelector from "./VariantSelector.vue"
import Spinner from "./Spinner.vue"
import { useApp } from "@/stores/app"
import {
  addFile,
  attachments,
  clearAttachments,
  composerFocusRequest,
  draft,
  removeAttachment,
  type Attachment,
} from "@/stores/draft"
import { openImage } from "@/stores/lightbox"
import { usePhotos } from "@/stores/photos"
import { useServer } from "@/stores/server"
import { useMcp } from "@/stores/mcp"
import { openRequests, requestOpen } from "@/stores/shortcuts"
import { openSearch } from "@/stores/search"
import { theme, toggleTheme } from "@/theme"
import {
  SLASH_MENU_ROWS,
  expandSlashCommands,
  parseSlash,
  rankSlashCommands,
  slashQuery,
  type SlashCommand,
} from "@/utils/slash"
import { acceptsText, answerFromText, visibleFields } from "@/utils/form"
import { isEmailApprovalForm } from "@/utils/emailApproval"

const app = useApp()
const { sending, isBusy, awaitingUser, pendingForms } = app.chat
const { abort, compact, newChat, regenerateTitle, renameSession, replyForm, runCommand, sendMessage } = app
const { commands, directory, selectedModelInfo, selectedModelVariants } = useServer()
const mcp = useMcp()
const photos = usePhotos()

/**
 * Open the MCP servers dialog, which is the one command here that needs the
 * server rather than just the UI.
 */
function openMcpServers() {
  const client = app.connection.client.value
  if (!client) return
  mcp.show(client, directory.value ?? undefined)
}

/** The editor is a contenteditable box: pictures live among the words. */
const editor = ref<HTMLDivElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const dragging = ref(false)
/** A typed answer to a pending question is in flight. */
const answering = ref(false)

const isImage = (mime: string) => mime.startsWith("image/")

const attachmentsUnsupported = () =>
  attachments.value.length > 0 &&
  selectedModelInfo.value != null &&
  !(selectedModelInfo.value.capabilities?.input ?? []).some((kind) => kind === "image" || kind === "file")

/**
 * The pending question this composer can answer, if any.
 *
 * A question card carries only what is *chosen*; a free-form answer is typed
 * here, so a question waiting on one turns the composer into its input.
 */
const answerableForm = computed(() =>
  pendingForms.value.find((form) => !isEmailApprovalForm(form) && visibleFields(form).some(acceptsText)),
)
const emailApprovalPending = computed(() => pendingForms.value.some(isEmailApprovalForm))
const placeholder = computed(() =>
  answerableForm.value ? "Type your answer…" : emailApprovalPending.value ? "Review the email approval above…" : "",
)

/* ---------------------------- slash commands ----------------------------- */

/**
 * The commands this app runs itself, mirroring the TUI's own `/` list.
 *
 * Only the ones that mean something here: the TUI's `/editor`, `/worktrees`,
 * `/plugins` and friends have no counterpart in this app, so they are left out
 * rather than listed and then refused.
 */
const localCommands = computed<SlashCommand[]>(() => [
  { display: "/new", description: "Start a new conversation", run: () => newChat() },
  { display: "/models", description: "Switch model", run: () => requestOpen("model") },
  {
    display: "/sessions",
    description: "Show this project's conversations",
    aliases: ["resume", "continue"],
    run: () => requestOpen("chats"),
  },
  { display: "/search", description: "Search conversations", run: () => openSearch() },
  { display: "/mcps", description: "MCP servers", run: () => openMcpServers() },
  { display: "/connect", description: "Connect an integration", run: () => requestOpen("integrations") },
  // The one command of this app's own that takes an argument, as the TUI's
  // `/rename <title>` does: `run` is handed the text typed after the name.
  { display: "/rename", description: "Rename this conversation", insert: true, run: renameCurrent },
  {
    display: "/retitle",
    description: "Regenerate this conversation's title",
    run: async () => {
      await regenerateTitle()
    },
  },
  { display: "/compact", description: "Compact the conversation", run: () => compact() },
  {
    display: "/theme",
    description: `Switch to ${theme.value === "dark" ? "light" : "dark"} mode`,
    aliases: ["themes"],
    run: () => toggleTheme(),
  },
  {
    display: "/clear",
    description: "Clear the draft",
    run: () => {
      draft.value = ""
    },
  },
  // The TUI only offers its variant command when the model has variants to
  // offer; the same rule keeps the row out of the list here.
  ...(selectedModelVariants.value.length
    ? [
        {
          display: "/variants",
          description: "Switch model variant",
          aliases: ["thinking", "effort"],
          run: () => requestOpen("effort"),
        },
      ]
    : []),
])

/**
 * The server's commands, as rows.
 *
 * Always inserted, never run from here: what a command expands to is the
 * server's business, and the text typed after it is its argument.
 */
const serverCommands = computed<SlashCommand[]>(() =>
  commands.value.map((command) => ({
    display: `/${command.name}`,
    description: command.description,
    insert: true,
  })),
)

/** Every row the menu can show, aliases and all. */
const slashRows = computed(() => expandSlashCommands([...localCommands.value, ...serverCommands.value]))

/** The filter text while the caret sits inside a leading `/` token. */
const slash = ref<string | null>(null)
/** Index of the highlighted row, into `slashItems`. */
const slashSelected = ref(0)
const menuOpen = computed(() => slash.value !== null)
const slashItems = computed(() => rankSlashCommands(slash.value ?? "", slashRows.value))

/**
 * Re-read the menu from the caret.
 *
 * The menu follows the caret, so every input, click and arrow key has to ask
 * the question again: is the caret still inside a leading `/` token? A query
 * that actually changed restarts the highlight, while a caret that moved within
 * the same text leaves it where it was.
 */
function syncMenu() {
  const next = slashQuery(textBeforeCaret()) ?? null
  if (next === slash.value) return
  slash.value = next
  slashSelected.value = 0
}

/** Walk the highlight, wrapping at both ends. */
function moveSelection(delta: number) {
  const count = slashItems.value.length
  if (!count) return
  const next = (slashSelected.value + delta) % count
  slashSelected.value = next < 0 ? next + count : next
}

/**
 * Take a row.
 *
 * A row that only writes a command into the prompt leaves the caret after it,
 * so its arguments can be typed; one that acts on its own runs instead. Either
 * way the typed `/query` is consumed — a picker opened from `/models` must not
 * leave the word behind in the box.
 */
function acceptCommand(index = slashSelected.value) {
  const choice = slashItems.value[index]
  if (!choice) return
  slash.value = null
  if (!choice.insert) {
    draft.value = ""
    void nextTick(() => editor.value?.focus())
    void choice.run?.("")
    return
  }
  draft.value = `${choice.display} `
  void nextTick(() => {
    const el = editor.value
    if (!el) return
    el.focus()
    placeCaretAtEnd()
  })
}

/**
 * Keys the command menu claims.
 *
 * While it is open the caret only ever moves through the list: Enter picks a
 * row instead of sending, and PageUp, PageDown, Home and End walk it. Escape
 * closes the menu and leaves the text alone.
 */
function handleMenuKey(event: KeyboardEvent): boolean {
  switch (event.key) {
    case "ArrowDown":
      moveSelection(1)
      break
    case "ArrowUp":
      moveSelection(-1)
      break
    case "PageDown":
      moveSelection(SLASH_MENU_ROWS)
      break
    case "PageUp":
      moveSelection(-SLASH_MENU_ROWS)
      break
    case "Home":
      slashSelected.value = 0
      break
    case "End":
      slashSelected.value = Math.max(0, slashItems.value.length - 1)
      break
    case "Tab":
      acceptCommand()
      break
    case "Enter":
      if (event.shiftKey || event.isComposing) return false
      acceptCommand()
      break
    case "Escape":
      slash.value = null
      break
    default:
      return false
  }
  event.preventDefault()
  return true
}

/** Rename the open conversation, for `/rename`. */
async function renameCurrent(title: string) {
  const sessionID = app.sessions.currentID.value
  if (!sessionID || !title.trim()) return
  await renameSession(sessionID, title.trim(), directory.value)
}

/* ------------------------------ inline editor ---------------------------- */

/** One file's place in the serialized text. */
interface Mention {
  id: string
  start: number
  end: number
  text: string
}

/** The last caret seen inside the editor, restored when a button stole focus. */
let savedRange: Range | null = null
/** What the editor last wrote to `draft`, so the watcher can ignore its echo. */
let echoed = ""

/**
 * The invisible character that gives a line box to a line with nothing on it.
 *
 * `white-space: pre-wrap` does not collapse the text, but it does hang a break
 * that ends it: the newline keeps no line box, so a break typed at the end of the
 * prompt is not drawn until a character follows it — the first Shift+Enter looks
 * like it did nothing. An empty line's only content is a zero-width space, so
 * this is what makes the line real, and the serializer drops it again so it never
 * reaches the prompt.
 */
const HANGING_BREAK = "\u200b"

/**
 * Walk the editor's DOM into the text the prompt carries.
 *
 * A chip stands for its token: the token is not in the visible tree (the
 * thumbnail is), so it is written here instead, and its range recorded — that
 * range is what anchors the picture between the words when the message is sent.
 * A zero-width space that holds a line open above a leading picture is dropped:
 * it holds a caret, not words.
 */
function serializeEditor(): { text: string; mentions: Mention[] } {
  const root = editor.value
  if (!root) return { text: "", mentions: [] }
  let text = ""
  const mentions: Mention[] = []
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += (node.textContent ?? "").replace(/\u200b/g, "")
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const element = node as HTMLElement
    const id = element.dataset.attId
    if (id) {
      const attachment = attachments.value.find((item) => item.id === id)
      if (attachment) {
        const start = text.length
        text += attachment.token
        mentions.push({ id, start, end: text.length, text: attachment.token })
      }
      return
    }
    if (element.tagName === "BR") {
      text += "\n"
      return
    }
    for (const child of element.childNodes) walk(child)
  }
  for (const child of root.childNodes) walk(child)
  return { text, mentions }
}

/** The editor's text up to the caret, with no attachment tokens. */
function textBeforeCaret(): string {
  const root = editor.value
  const selection = window.getSelection()
  if (!root || !selection?.rangeCount) return ""
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer)) return ""
  const before = range.cloneRange()
  before.selectNodeContents(root)
  before.setEnd(range.startContainer, range.startOffset)
  return before.toString().replace(/\u00a0/g, " ").replace(/\u200b/g, "")
}

/** The caret, the last one seen, or the end of the text. */
function currentRange(): Range {
  const root = editor.value
  if (!root) return document.createRange()
  const selection = window.getSelection()
  if (selection?.rangeCount && root.contains(selection.getRangeAt(0).startContainer)) {
    return selection.getRangeAt(0)
  }
  if (savedRange && root.contains(savedRange.startContainer)) return savedRange
  const range = document.createRange()
  range.selectNodeContents(root)
  range.collapse(false)
  return range
}

function placeCaretAtEnd() {
  const root = editor.value
  if (!root) return
  const range = document.createRange()
  const last = root.lastChild
  const tail = last?.nodeType === Node.TEXT_NODE ? (last.textContent ?? "") : ""
  if (tail.endsWith(HANGING_BREAK)) {
    // The filler holds the last line open; it is not where the caret belongs.
    // Landing after it would make the first Backspace collapse the line rather
    // than remove the break that made it.
    range.setStart(last!, tail.length - 1)
    range.collapse(true)
  } else {
    range.selectNodeContents(root)
    range.collapse(false)
  }
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  savedRange = range.cloneRange()
}

/**
 * Give a picture that has no words above it an empty line to put the caret on.
 *
 * A picture is a block: the caret cannot sit directly before it unless a line
 * box leads to it, so a leading picture would be impossible to type above. A
 * zero-width space is that invisible line; the serializer drops it.
 */
function ensureLineBefore(node: Node) {
  const prev = node.previousSibling
  const empty = !prev || (prev.nodeType === Node.TEXT_NODE && (prev as Text).data === "")
  const atom =
    prev &&
    prev.nodeType === Node.ELEMENT_NODE &&
    ((prev as HTMLElement).dataset.kind === "image" || (prev as HTMLElement).tagName === "BR")
  if (!empty && !atom) return
  node.parentNode?.insertBefore(document.createTextNode(HANGING_BREAK), node)
}

/**
 * Whether the caret already sits before the filler that holds its line open.
 *
 * The filler is invisible and never reaches the prompt, but writing a second one
 * every time the key is pressed would still be litter.
 */
function lineIsHeld(range: Range): boolean {
  const root = editor.value
  if (!root) return false
  const rest = range.cloneRange()
  rest.selectNodeContents(root)
  rest.setStart(range.startContainer, range.startOffset)
  return rest.toString().startsWith(HANGING_BREAK)
}

/**
 * Put a node at the caret and leave the caret after it.
 *
 * `trailing` adds the space a chip needs so typing continues on the far side of
 * the picture rather than inside its element. `filler` is written after the node
 * and holds the line it starts open — see `HANGING_BREAK` — with the caret left
 * before it, so Backspace takes the break rather than the invisible filler.
 */
function insertAtCaret(node: Node, trailing = false, filler = "") {
  const root = editor.value
  if (!root) return
  const range = currentRange()
  root.focus()
  range.deleteContents()
  const tail = trailing ? document.createTextNode(" ") : null
  const hold = filler && !lineIsHeld(range) ? document.createTextNode(filler) : null
  const fragment = document.createDocumentFragment()
  fragment.append(node)
  if (hold) fragment.append(hold)
  if (tail) fragment.append(tail)
  range.insertNode(fragment)
  if (node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).dataset.kind === "image") {
    ensureLineBefore(node)
  }
  const after = document.createRange()
  if (tail) {
    after.setStart(tail, 1)
  } else if (hold) {
    after.setStartBefore(hold)
  } else {
    after.setStartAfter(node)
  }
  after.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(after)
  savedRange = after.cloneRange()
  onEditorInput()
}

/**
 * The chip that stands for an attachment in the text.
 *
 * It is inert to editing — the caret steps over it as one unit — and has no
 * text of its own, so the editor's visible text and the prompt's text stay the
 * same apart from the token the serializer writes.
 */
function chipNode(attachment: Attachment): HTMLElement {
  const chip = document.createElement("span")
  chip.className = "composer-att"
  chip.contentEditable = "false"
  chip.dataset.attId = attachment.id
  chip.dataset.kind = isImage(attachment.mime) ? "image" : "file"
  if (!isImage(attachment.mime)) chip.dataset.name = attachment.filename
  chip.title = isImage(attachment.mime)
    ? `${attachment.filename} — click to enlarge`
    : attachment.filename

  if (isImage(attachment.mime)) {
    const image = document.createElement("img")
    image.src = attachment.url
    image.alt = attachment.filename
    // The pointer already promises a zoom, so one click has to deliver it, as
    // it does for every other picture in the app. Keeping the mousedown off the
    // editor leaves the caret where the writer put it, so closing the overlay
    // returns to the same place in the text.
    image.addEventListener("mousedown", (event) => event.preventDefault())
    image.addEventListener("click", (event) => {
      event.preventDefault()
      event.stopPropagation()
      openImage(attachment.url, attachment.filename)
    })
    chip.append(image)
  }

  const remove = document.createElement("button")
  remove.type = "button"
  remove.className = "composer-att-remove"
  remove.title = `Remove ${attachment.filename}`
  remove.setAttribute("aria-label", `Remove ${attachment.filename}`)
  remove.addEventListener("mousedown", (event) => event.preventDefault())
  remove.addEventListener("click", (event) => {
    event.preventDefault()
    event.stopPropagation()
    chip.remove()
    removeAttachment(attachment.id)
    onEditorInput()
    editor.value?.focus()
  })
  chip.append(remove)
  return chip
}

/** Rebuild the visible editor from the draft and its attachments. */
function rebuildEditor() {
  const root = editor.value
  if (!root) return
  const value = draft.value
  const found: Array<{ index: number; attachment: Attachment }> = []
  for (const attachment of attachments.value) {
    const index = value.indexOf(attachment.token)
    if (index >= 0) found.push({ index, attachment })
  }
  found.sort((a, b) => a.index - b.index)

  const fragment = document.createDocumentFragment()
  let at = 0
  for (const { index, attachment } of found) {
    if (index < at) continue
    if (index > at) fragment.append(document.createTextNode(value.slice(at, index)))
    const chip = chipNode(attachment)
    fragment.append(chip)
    if (isImage(attachment.mime)) ensureLineBefore(chip)
    at = index + attachment.token.length
  }
  if (at < value.length) fragment.append(document.createTextNode(value.slice(at)))
  // A draft that ends with a break needs the filler in the DOM too: rebuilt as
  // a bare trailing newline it would be a line the reader cannot see and the
  // caret cannot stand on.
  if (value.endsWith("\n")) fragment.append(document.createTextNode(HANGING_BREAK))
  root.replaceChildren(fragment)
  echoed = value
  syncMenu()
}

/**
 * Write the editor's state back to the shared draft and prune attachments whose
 * chips the reader deleted (selecting a chip and pressing Backspace, say).
 */
function onEditorInput() {
  const { text, mentions } = serializeEditor()
  const alive = new Set(mentions.map((mention) => mention.id))
  if (attachments.value.some((attachment) => !alive.has(attachment.id))) {
    attachments.value = attachments.value.filter((attachment) => alive.has(attachment.id))
  }
  echoed = text
  draft.value = text
  syncMenu()
}

/** Insert one already-attached file at the caret. */
function insertAttachment(attachment: Attachment) {
  // A picture takes its own line; the space after it is where the caret goes so
  // typing continues below it. A file chip is a word in the text and does too.
  insertAtCaret(chipNode(attachment), true)
}

/** Attach a picked, pasted or dropped file and put it where the caret was. */
async function insertFiles(files: ArrayLike<File> | null | undefined) {
  if (!files) return
  for (const file of Array.from(files)) {
    const attachment = await addFile(file)
    if (attachment) insertAttachment(attachment)
  }
  editor.value?.focus()
}

function pickFiles() {
  // Clicking the button takes the selection with it; the saved range is the
  // caret the picture will land on when the dialog returns.
  fileInput.value?.click()
}

function onFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  void insertFiles(input.files)
  input.value = ""
}

/** A file pasted from the clipboard, or an image pasted as markup. */
function pastedFiles(data: DataTransfer | null): File[] {
  if (!data) return []
  const files: File[] = []
  for (let i = 0; i < data.items.length; i++) {
    const item = data.items[i]
    if (item.kind !== "file") continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  if (files.length || !data.getData) return files
  // Some sources put a copied image only in the HTML flavour. Take its first
  // data: image so Ctrl+V from a picture viewer is not a dead key.
  const html = data.getData("text/html")
  if (!html) return files
  const parsed = new DOMParser().parseFromString(html, "text/html")
  const source = parsed.querySelector('img[src^="data:image/"]')?.getAttribute("src")
  if (source) {
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(source)
    if (match) {
      try {
        const binary = atob(match[2])
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        files.push(new File([bytes], `pasted-image-${Date.now()}.${match[1].split("/")[1] || "png"}`, { type: match[1] }))
      } catch {
        /* not decodable; paste the text instead */
      }
    }
  }
  return files
}

function onPaste(event: ClipboardEvent) {
  const files = pastedFiles(event.clipboardData)
  if (files.length) {
    event.preventDefault()
    void insertFiles(files)
    return
  }
  // Plain text is inserted as a text node so newlines stay newlines and no
  // markup from the source survives into the prompt.
  const text = event.clipboardData?.getData("text/plain")
  if (text) {
    event.preventDefault()
    // A pasted text that ends on a break needs the filler for the same reason a
    // typed one does.
    insertAtCaret(document.createTextNode(text), false, text.endsWith("\n") ? HANGING_BREAK : "")
  }
}

function onDrop(event: DragEvent) {
  dragging.value = false
  const point = (event as DragEvent & { clientX: number; clientY: number })
  const range = (
    document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }
  ).caretRangeFromPoint?.(point.clientX, point.clientY)
  if (range && editor.value?.contains(range.startContainer)) {
    // The drop point is the caret for this insert, even though the drag left the
    // old selection in place.
    savedRange = range.cloneRange()
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }
  void insertFiles(event.dataTransfer?.files)
}

/* ----------------------------- google photos ------------------------------ */

/**
 * What the Google Photos button is doing, in one line.
 *
 * The picking happens in the browser, so this title is the only thing telling
 * the user why the composer's button is spinning.
 */
const photosTitle = computed(() => {
  switch (photos.phase.value) {
    case "authorizing":
      return "Waiting for the Google sign-in…"
    case "picking":
      return "Pick photos in the Google Photos tab…"
    case "attaching":
      return "Attaching the picked photos…"
    default:
      return photos.configured.value
        ? "Attach photos from Google Photos"
        : "Attach from Google Photos (no Google OAuth client found — see the README)"
  }
})

/** The same states, said in the strip under the input, where a Cancel button sits. */
const photosProgress = computed(() => {
  switch (photos.phase.value) {
    case "authorizing":
      return "Waiting for the Google sign-in in the tab that just opened…"
    case "picking":
      return "Pick photos in the Google Photos tab; they land here when you are done."
    case "attaching":
      return "Attaching the picked photos…"
    default:
      return ""
  }
})

/** A picked photo goes in at the caret, exactly as a pasted one does. */
async function pickPhotos() {
  await photos.pick((file) => insertFiles([file]))
}

// Ctrl+Shift+I is handled in ChatShell and arrives here as a counter bump; the
// shortcut stands in for the button, so it only acts while the button is shown.
watch(
  () => openRequests.photos,
  () => {
    if (photos.available.value) void pickPhotos()
  },
)

/* ------------------------------- composer -------------------------------- */

watch(draft, (value) => {
  if (value !== echoed) rebuildEditor()
})

/** Focus the editor and leave the caret at the end of what is there. */
function focusEditor() {
  const el = editor.value
  if (!el) return
  el.focus()
  placeCaretAtEnd()
}

watch(composerFocusRequest, () => nextTick(focusEditor))

/**
 * Take the keyboard when the composer appears. A request can arrive before the
 * composer exists — picking a project while a diff is open has to close the diff
 * first, which mounts it — and a watcher cannot see a value that changed before
 * it was set up.
 */
/** Where a caret inside the editor was last seen; a button can take it away. */
function rememberSelection() {
  const root = editor.value
  const selection = window.getSelection()
  if (!root || !selection?.rangeCount) return
  const range = selection.getRangeAt(0)
  if (root.contains(range.startContainer)) savedRange = range.cloneRange()
}

onMounted(() => {
  document.addEventListener("selectionchange", rememberSelection)
  rebuildEditor()
  nextTick(() => {
    focusEditor()
    void photos.init()
  })
})

onBeforeUnmount(() => document.removeEventListener("selectionchange", rememberSelection))

async function submit() {
  // While the menu is open, sending picks a row — the same thing Enter does —
  // so clicking the arrow beside a half-typed command completes it rather than
  // mailing `/mod` to the model.
  if (menuOpen.value) {
    acceptCommand()
    return
  }

  const text = draft.value
  const hasFiles = attachments.value.length > 0
  if ((!text.trim() && !hasFiles) || sending.value || answering.value) return

  const files = fileParts()

  const parsed = parseSlash(text)

  // A command of this app's own that takes an argument, as the TUI's
  // `/rename <title>` does. It never becomes a prompt: the action owns the
  // text after the name.
  const own = parsed
    ? slashRows.value.find((row) => row.display === `/${parsed.name}` && row.insert && row.run)
    : undefined
  if (parsed && own) {
    draft.value = ""
    clearAttachments()
    await nextTick()
    await own.run?.(parsed.arguments)
    return
  }

  // A command the server knows. It expands the template itself, so the name
  // and the argument string are all that travel — and a name the server has
  // never heard of falls through to an ordinary prompt, which is what keeps a
  // mistyped `/modles` from being swallowed.
  if (parsed && commands.value.some((command) => command.name === parsed.name)) {
    const pending = [...attachments.value]
    draft.value = ""
    clearAttachments()
    await nextTick()
    try {
      // A command owns its own text, so the prompt's mention offsets do not
      // apply to the argument string; its files travel unattached to a position.
      await runCommand(parsed.name, parsed.arguments, files.map(({ mention: _mention, ...file }) => file))
    } catch {
      draft.value = text
      attachments.value = pending
    }
    return
  }

  // A pending question claims the line: replying to it is what frees the parked
  // run, and the card clears itself once the server has the answer. Attachments
  // mean the message rather than an answer, so they go the normal way.
  const form = hasFiles ? undefined : answerableForm.value
  const answer = form ? answerFromText(form, text) : null
  if (form && answer) {
    draft.value = ""
    await nextTick()
    answering.value = true
    try {
      await replyForm(form.sessionID, form.id, answer)
    } catch {
      draft.value = text
    } finally {
      answering.value = false
    }
    return
  }

  const pending = [...attachments.value]

  draft.value = ""
  clearAttachments()
  await nextTick()

  try {
    await sendMessage(text, files)
  } catch {
    draft.value = text
    attachments.value = pending
  }
}

/**
 * The file parts of this message, each carrying where it sits in the text.
 *
 * The order is the order of the chips, so the server's own part list reads the
 * prompt the way it was written.
 */
function fileParts() {
  const { mentions } = serializeEditor()
  const byId = new Map(mentions.map((mention) => [mention.id, mention]))
  return attachments.value
    .filter((attachment) => byId.has(attachment.id))
    .sort((a, b) => (byId.get(a.id)?.start ?? 0) - (byId.get(b.id)?.start ?? 0))
    .map((attachment) => {
      const mention = byId.get(attachment.id)!
      return {
        type: "file" as const,
        mime: attachment.mime,
        url: attachment.url,
        filename: attachment.filename,
        mention: { start: mention.start, end: mention.end, text: mention.text },
      }
    })
}

async function stop() {
  await abort()
}

function onKeydown(event: KeyboardEvent) {
  if (menuOpen.value && handleMenuKey(event)) return
  if (event.key !== "Enter") return
  // Shift+Enter is a newline, written as a text node so it is one line in the
  // prompt too (a <br> would need translating back). The filler after it is what
  // gives the break a line of its own: hanging at the end of the text, it would
  // not be drawn, so one press of the key would look like nothing.
  if (event.shiftKey) {
    event.preventDefault()
    insertAtCaret(document.createTextNode("\n"), false, HANGING_BREAK)
    return
  }
  if (event.isComposing) return
  event.preventDefault()
  void submit()
}
</script>

<template>
  <div class="composer-wrap">
    <div
      class="composer"
      :class="{ dragging }"
      @dragover.prevent="dragging = true"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
    >
      <div
        v-if="photos.error.value || photos.notice.value || photos.busy.value"
        class="photos-status"
        :class="{ bad: !!photos.error.value }"
      >
        <span class="photos-text">{{ photos.busy.value ? photosProgress : photos.error.value || photos.notice.value }}</span>
        <button v-if="photos.busy.value" type="button" class="photos-action" @click="photos.cancel()">Cancel</button>
        <button v-else type="button" class="photos-action" title="Dismiss" @click="photos.clearMessages()">
          ×
        </button>
      </div>

      <div class="input-wrap">
        <SlashMenu
          v-if="menuOpen"
          :items="slashItems"
          :selected="slashSelected"
          @pick="acceptCommand"
        />
        <!-- Pictures sit inline in the text, at the caret they were pasted or
             picked into; the draft is the text plus the tokens they stand for. -->
        <div
          ref="editor"
          class="input"
          :class="{ empty: !draft }"
          contenteditable="true"
          role="textbox"
          aria-multiline="true"
          spellcheck="false"
          :data-placeholder="placeholder"
          @input="onEditorInput"
          @click="syncMenu"
          @keyup="syncMenu"
          @blur="slash = null"
          @keydown="onKeydown"
          @paste="onPaste"
        ></div>
        <ShortcutBadge modifier="alt" key-label="C" />
      </div>

      <div class="bar">
        <div class="bar-left">
          <input
            ref="fileInput"
            class="file-input"
            type="file"
            multiple
            @change="onFilePicked"
          />
          <AppTooltip label="Attach files">
            <button type="button" class="attach" aria-label="Attach files" @click="pickFiles">
              <Paperclip :size="16" />
            </button>
          </AppTooltip>
          <AppTooltip
            v-if="photos.available.value"
            :label="photos.configured.value ? photosTitle : 'Attach from Google Photos'"
            :hint="photos.configured.value ? undefined : 'No Google OAuth client found — see the README'"
            keys="Ctrl+Shift+I"
          >
            <button
              type="button"
              class="attach photos"
              :class="{ busy: photos.busy.value }"
              :disabled="photos.busy.value"
              aria-label="Attach from Google Photos"
              @click="pickPhotos"
            >
              <Spinner v-if="photos.busy.value" :size="15" />
              <Images v-else :size="16" />
              <ShortcutBadge modifier="ctrl" key-label="⇧I" />
            </button>
          </AppTooltip>
          <div class="control-group" title="Model and reasoning effort">
            <ModelSelector :grouped="selectedModelVariants.length ? 'start' : 'both'" />
            <template v-if="selectedModelVariants.length">
              <span class="control-divider" aria-hidden="true" />
              <VariantSelector grouped />
            </template>
          </div>
          <span v-if="attachmentsUnsupported()" class="warn" title="The selected model may not accept images">
            <TriangleAlert :size="12" /> model may not accept images
          </span>
        </div>
        <div class="bar-right">
          <!-- A question parks the turn without streaming, so "stop" must show
               there too: it withdraws the question and frees the run. -->
          <AppTooltip v-if="isBusy || awaitingUser" label="Stop" keys="Alt+X" side="top">
            <button class="send stop" aria-label="Stop" @click="stop">
              <ShortcutBadge modifier="alt" key-label="X" />
              <Square :size="14" fill="currentColor" />
            </button>
          </AppTooltip>
          <AppTooltip v-else label="Send" keys="Enter" side="top">
            <button
              class="send"
              :disabled="(!draft.trim() && !attachments.length) || sending"
              aria-label="Send"
              @click="submit"
            >
              <ArrowUp :size="16" />
            </button>
          </AppTooltip>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.composer-wrap {
  /* A gutter each side, matching the message content: the avatars hang outside
     that width, so the card lines up with the bubbles rather than with them. */
  padding: 6px 40px 12px;
  max-width: var(--content-width);
  margin: 0 auto;
  width: 100%;
}
@media (max-width: 900px) {
  .composer-wrap {
    padding: 6px 16px 12px;
  }
}
.composer {
  position: relative;
  border: 1px solid var(--border);
  background: var(--bg-input);
  border-radius: var(--radius-lg);
  padding: 10px 12px 8px;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.12);
  transition: border-color 0.12s;
}
.composer:focus-within {
  border-color: var(--border-strong);
}
.composer.dragging {
  border-color: var(--accent);
  border-style: dashed;
}
.photos-status {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 2px 8px;
  padding: 6px 8px 6px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-size: 12.5px;
  line-height: 1.4;
}
.photos-status.bad {
  border-color: color-mix(in srgb, var(--danger) 45%, var(--border));
  color: var(--danger);
}
.photos-text {
  flex: 1;
  min-width: 0;
}
.photos-action {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.photos-action:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.file-input {
  display: none;
}
.attach {
  position: relative;
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  display: grid;
  place-items: center;
  transition: background 0.12s, color 0.12s;
}
.attach:hover:not(:disabled) {
  background: var(--bg-active);
  color: var(--text);
}
.attach:disabled {
  opacity: 0.75;
  cursor: default;
}
.attach.photos:hover:not(:disabled) {
  color: var(--accent);
}
.input-wrap {
  position: relative;
}
.input {
  width: 100%;
  max-height: 320px;
  overflow-y: auto;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 15px;
  line-height: 1.5;
  padding: 2px 4px 8px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.input.empty::before {
  content: attr(data-placeholder);
  color: var(--text-muted);
  pointer-events: none;
}
/* A picture or file in the text: one unit for the caret, with a remove button
   that is not part of the text it stands for. `:deep` because the chips are
   built by the serializer, not by the template, so they carry no scope id. */
.input :deep(.composer-att) {
  position: relative;
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
  height: 36px;
  max-width: 220px;
  margin: 0 2px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-elevated);
  cursor: default;
}
/* A picture is a block of its own: the words before it end the line, the words
   after it start a new one, and nothing sits beside it. */
.input :deep(.composer-att[data-kind="image"]) {
  display: block;
  width: fit-content;
  height: auto;
  max-width: 100%;
  margin: 8px 0;
  border-radius: 8px;
}
.input :deep(.composer-att img) {
  display: block;
  max-width: 100%;
  max-height: 280px;
  width: auto;
  height: auto;
  cursor: zoom-in;
}
.input :deep(.composer-att[data-kind="file"]) {
  padding: 0 22px 0 8px;
  color: var(--text-muted);
  font-size: 12.5px;
}
.input :deep(.composer-att[data-kind="file"])::before {
  content: attr(data-name);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.input :deep(.composer-att-remove) {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.62);
  color: #fff;
  font-size: 12px;
  line-height: 1;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.input :deep(.composer-att-remove)::before {
  content: "×";
}
.input :deep(.composer-att-remove:hover) {
  background: rgba(0, 0, 0, 0.85);
}
.bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bar-left {
  display: flex;
  align-items: center;
  /* Tight: the bar carries four controls plus the attach button on one line. */
  gap: 6px;
  flex-wrap: wrap;
  /* Shrink below the contents so the model pill yields instead of pushing the
     send button out of the bar. */
  min-width: 0;
}
/* One pill for the two things a run needs: which model, and how hard it thinks.
   The segments inside it are the selectors themselves, so each keeps its own
   popup and its own shortcut. Not clipped: the Alt-key badges float above the
   segments, and each segment rounds its own end instead. */
.control-group {
  display: inline-flex;
  align-items: center;
  height: 32px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg-elevated);
  transition: border-color 0.12s;
  /* Let the pill shrink with the bar; its segments keep their own floors. */
  min-width: 0;
}
.control-group:focus-within {
  border-color: var(--accent);
}
.control-group > * {
  display: inline-flex;
  min-width: 0;
}
.control-divider {
  width: 1px;
  height: 16px;
  flex: none;
  background: var(--border);
}
.warn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--accent);
}
.bar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
}
.send {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: none;
  background: var(--accent);
  color: var(--accent-text);
  display: grid;
  place-items: center;
  transition: background 0.12s, opacity 0.12s;
}
.send:hover:not(:disabled) {
  background: var(--accent-hover);
}
.send:disabled {
  opacity: 0.4;
  cursor: default;
}
.send.stop {
  position: relative;
  background: var(--bg-active);
  color: var(--text);
}
</style>
