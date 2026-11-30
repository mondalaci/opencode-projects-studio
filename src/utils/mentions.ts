import type { PromptFileAttachment } from "@/api/types"

/**
 * A user message's content, in the order it was written.
 *
 * The v2 message keeps text and files side by side: a file part may point at a
 * mention — a token inside the text — and that range is where the picture was
 * placed. Splitting the text at those ranges is what lets a prompt be drawn with
 * pictures between its words rather than collected under them.
 */
export type UserSegment =
  | { type: "text"; text: string }
  | { type: "file"; file: PromptFileAttachment }

interface Anchored {
  file: PromptFileAttachment
  start: number
  end: number
}

function validMention(file: PromptFileAttachment, text: string): Anchored | null {
  const mention = file.mention
  if (!mention) return null
  const { start, end } = mention
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null
  if (start < 0 || end < start || end > text.length) return null
  if (text.slice(start, end) !== mention.text) return null
  return { file, start, end }
}

/**
 * The message as alternating prose and files.
 *
 * Files without a (valid) mention belong to messages written before composers
 * placed them, so they keep the old shape: drawn after the text.
 */
export function userSegments(text: string, files?: PromptFileAttachment[]): UserSegment[] {
  if (!files?.length) return text ? [{ type: "text", text }] : []

  const anchored: Anchored[] = []
  const trailing: PromptFileAttachment[] = []
  for (const file of files) {
    const hit = validMention(file, text)
    if (hit) anchored.push(hit)
    else trailing.push(file)
  }
  anchored.sort((a, b) => a.start - b.start)

  const segments: UserSegment[] = []
  let at = 0
  for (const { file, start, end } of anchored) {
    // Overlapping mentions cannot both be placed; the later file falls to the
    // end rather than being drawn on top of the earlier one.
    if (start < at) {
      trailing.push(file)
      continue
    }
    if (start > at) segments.push({ type: "text", text: text.slice(at, start) })
    segments.push({ type: "file", file })
    at = end
  }
  if (at < text.length) segments.push({ type: "text", text: text.slice(at) })
  for (const file of trailing) segments.push({ type: "file", file })
  if (!segments.length && text) segments.push({ type: "text", text })
  return segments
}
