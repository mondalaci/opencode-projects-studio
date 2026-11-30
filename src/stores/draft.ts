import { ref } from "vue"

export interface Attachment {
  id: string
  mime: string
  /** Data URL (base64) sent as the file part `url`. */
  url: string
  filename: string
  /**
   * The text that stands for the attachment in the draft.
   *
   * The composer draws a picture where the caret was, not a filename, but the
   * prompt is still text plus files: the token is what the file part's mention
   * points at, so the image travels between the words it was placed between.
   * It is unique per draft, so one filename picked twice still has two anchors.
   */
  token: string
}

/**
 * The composer is one field for the whole app.
 *
 * What is typed — and what is attached — is not filed under a project:
 * switching projects or conversations leaves the text where it is, so a prompt
 * written while looking at one project can be sent to whichever conversation
 * is open when it is submitted.
 */

/** Shared composer draft so empty-state suggestions can prefill the input. */
export const draft = ref("")

/**
 * Files attached to the composer (picked, pasted or dropped), sent as file parts.
 *
 * Their place in the text is not stored here: the composer's DOM is the only
 * editor, and it reads the mention ranges back out of it when the message is
 * sent. This list is what the chips render from and what a failed send restores.
 */
export const attachments = ref<Attachment[]>([])

/** Bumped to ask the composer to focus its input (e.g. after a new chat). */
export const composerFocusRequest = ref(0)

export function requestComposerFocus() {
  composerFocusRequest.value += 1
}

let counter = 0
function nextId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID()
  return `att-${Date.now()}-${counter++}`
}

function readAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

/**
 * A token no other attachment in the draft uses.
 *
 * The bare filename reads well in a message a plain-text client shows, so it is
 * the first choice; a second `image.png` becomes `image-2.png` rather than
 * sharing (and stealing) the first one's mention.
 */
function uniqueToken(filename: string): string {
  const taken = new Set(attachments.value.map((item) => item.token))
  const want = `@${filename}`
  if (!taken.has(want)) return want
  const dot = filename.lastIndexOf(".")
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const suffix = dot > 0 ? filename.slice(dot) : ""
  for (let n = 2; ; n++) {
    const candidate = `@${stem}-${n}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}

/** Attach a picked, pasted or dropped file of any type. */
export async function addFile(file: File): Promise<Attachment | null> {
  const mime = file.type || "application/octet-stream"
  const url = await readAsDataUrl(file)
  if (!url) return null
  const isImage = mime.startsWith("image/")
  const extension = (mime.split("/")[1] || "bin").replace("+xml", "")
  const fallback = isImage ? `pasted-image-${Date.now()}.${extension}` : `file-${Date.now()}.${extension}`
  const filename = file.name && file.name !== "image.png" ? file.name : fallback
  const attachment: Attachment = {
    id: nextId(),
    mime,
    url,
    filename,
    token: uniqueToken(filename),
  }
  attachments.value = [...attachments.value, attachment]
  return attachment
}

export function removeAttachment(id: string) {
  attachments.value = attachments.value.filter((item) => item.id !== id)
}

export function clearAttachments() {
  attachments.value = []
}

export function useDraft() {
  return { draft, attachments }
}
