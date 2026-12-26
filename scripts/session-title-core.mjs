/**
 * Shared conversation-title helpers for the retitle plugin and the Studio.
 *
 * Browser-safe and dependency-free: the renderer bundles this module, while the
 * Node-side OpenRouter wrapper and the opencode plugin import it too.
 */

export const DEFAULT_TITLE_MODEL = "openrouter/deepseek/deepseek-v4.1-flash"

/** Prompts that are errands or acknowledgements, not conversation substance. */
const TRIVIAL_ERRAND =
  /^(?:push|commit)(?:\s+(?:all|it|changes|these|those|remaining|pending|the|and|then|now))*[.!?]*$/i

const TRIVIAL_ACK =
  /^(?:thanks?(?:\s+you)?|thank you|yes|yep|yeah|no|nope|ok(?:ay)?|continue|go on|proceed|done|great|nice|got it|looks good|lgtm|perfect|sure)[.!?]*$/i

/** Whether a user prompt is more than an errand or acknowledgement. */
export function isSubstantivePrompt(text) {
  const value = String(text ?? "").trim()
  if (!value) return false
  if (TRIVIAL_ERRAND.test(value) || TRIVIAL_ACK.test(value)) return false
  return true
}

/** The visible assistant text of one message, without reasoning or tools. */
function assistantText(message) {
  if (!message || typeof message !== "object" || message.type !== "assistant") return ""
  const content = Array.isArray(message.content) ? message.content : []
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
}

function trimText(value, limit) {
  const text = String(value ?? "").trim()
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

/**
 * Compact a conversation's messages into the material a title model needs:
 * the opening prompt, every user prompt, and a bounded transcript that keeps
 * the opening and the newest turns.
 */
export function titleMaterial(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : []
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : 12000
  const maxPromptChars = Number.isFinite(options.maxPromptChars) ? options.maxPromptChars : 1200
  const maxReplyChars = Number.isFinite(options.maxReplyChars) ? options.maxReplyChars : 1000

  const prompts = []
  const entries = []
  for (const message of list) {
    if (!message || typeof message !== "object") continue
    if (message.type === "user" && typeof message.text === "string") {
      const text = message.text.trim()
      if (!text) continue
      prompts.push(text)
      entries.push({ role: "user", text: trimText(text, maxPromptChars) })
      continue
    }
    if (message.type === "assistant") {
      const text = assistantText(message)
      if (text) entries.push({ role: "assistant", text: trimText(text, maxReplyChars) })
      continue
    }
    if (message.type === "compaction" && typeof message.summary === "string" && message.summary.trim()) {
      entries.push({ role: "note", text: `Conversation summary: ${trimText(message.summary, maxReplyChars)}` })
    }
  }

  const render = (entry) =>
    entry.role === "user"
      ? `User: ${entry.text}`
      : entry.role === "assistant"
        ? `Assistant: ${entry.text}`
        : entry.text

  let transcript = entries.map(render).join("\n\n")
  if (transcript.length > maxChars && entries.length > 2) {
    const chosen = new Set()
    let used = 0
    const first = render(entries[0])
    chosen.add(0)
    used += first.length + 2
    for (let i = entries.length - 1; i > 0; i--) {
      const piece = render(entries[i])
      if (used + piece.length + 2 > maxChars - 28) break
      chosen.add(i)
      used += piece.length + 2
    }
    const kept = [...chosen].sort((a, b) => a - b)
    const pieces = []
    for (let position = 0; position < kept.length; position++) {
      if (position > 0 && kept[position] !== kept[position - 1] + 1) {
        pieces.push("[… earlier turns omitted …]")
      }
      pieces.push(render(entries[kept[position]]))
    }
    transcript = pieces.join("\n\n")
  }

  return {
    firstPrompt: prompts[0] ?? "",
    prompts,
    transcript,
  }
}

export function parseTitleJson(text) {
  const raw = String(text ?? "").trim()
  if (!raw) return {}
  const unfenced = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim()
  const tryParse = (value) => {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  const direct = tryParse(unfenced)
  if (direct) return direct
  const start = unfenced.indexOf("{")
  const end = unfenced.lastIndexOf("}")
  if (start >= 0 && end > start) {
    const found = tryParse(unfenced.slice(start, end + 1))
    if (found) return found
  }
  return {}
}

export function normalizeAssessment(raw) {
  const value = raw && typeof raw === "object" ? raw : {}
  const adequate = value.adequate === true || value.adequate === "true"
  const requested = Number.parseInt(String(value.waitTurns ?? "1"), 10)
  const waitTurns = adequate ? 0 : Math.min(3, Math.max(1, Number.isFinite(requested) ? requested : 1))
  const reason = typeof value.reason === "string" ? value.reason.trim().slice(0, 300) : ""
  return { adequate, waitTurns, reason }
}

export function normalizeGeneratedTitle(raw) {
  const value = raw && typeof raw === "object" ? raw.title : raw
  if (typeof value !== "string") return ""
  let title = value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`“‘]+|["'`”’]+$/g, "")
    .replace(/^[-*•]\s*/, "")
    .replace(/[.!?;:,]+$/g, "")
    .trim()
  if (title.length > 80) {
    const cut = title.slice(0, 80)
    const space = cut.lastIndexOf(" ")
    title = (space > 40 ? cut.slice(0, space) : cut).trim()
  }
  return title
}

export function openRouterModel(spec) {
  const value = String(spec ?? "").trim()
  if (!value) return ""
  if (value.startsWith("openrouter/")) return value.slice("openrouter/".length)
  return value
}

/** Messages asking the title model whether a provisional title should stay. */
export function assessmentMessages({ title, firstPrompt }) {
  const system = `You judge provisional conversation titles. You receive the title generated from the opening user prompt and that prompt. Decide whether the title is a proper, durable subject for the conversation.

Mark adequate=false when:
- the opening prompt is a continuation or fragment that relies on unstated context (for example "can you also...", "fix it", "do the same", "push");
- the title captures an incidental implementation detail or a single narrow step instead of the subject;
- the title is generic or vague;
- the prompt is too short or deictic to establish a durable subject.

Otherwise mark adequate=true. Do not invent future work. Judge only whether this initial title is likely to hold as the conversation's subject.

For inadequate titles, set waitTurns to how many additional substantive user prompts to wait before regenerating: 1 when missing context should appear in the first reply or next prompt, 2 when a narrow detail needs another turn or two to reveal the broader subject, 3 when the opening prompt is very thin.

Return strict JSON only, with keys "adequate" (boolean), "waitTurns" (integer 1-3), and "reason" (short string).`

  const user = `Provisional title: ${trimText(title, 200)}

Opening user prompt:
"""
${trimText(firstPrompt, 4000)}
"""`

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ]
}

/** Messages asking the title model for a replacement subject from the transcript. */
export function generationMessages({ currentTitle, firstPrompt, transcript, readyGate = true }) {
  const readiness = readyGate
    ? `First decide whether the transcript has enough substantive material to name a durable subject. If it is still too thin, return "ready": false and an empty title; you will be asked again after another turn.`
    : `Always produce the best title possible from the available material.`

  const system = `You write concise subject lines for conversations. ${readiness}

When ready, write a title of 3-6 words in sentence case that names the main subject of the whole conversation, not just one command, formatting tweak, or implementation step. Prefer concrete nouns and verbs. Avoid generic titles such as "Fix bug" or "Code changes". Do not include quotes, backticks, a trailing period, or a project name unless it is essential. If the existing title already captures the main subject, you may keep it.

Return strict JSON only with keys "ready" (boolean) and "title" (string).`

  const parts = []
  if (currentTitle) parts.push(`Existing title: ${trimText(currentTitle, 200)}`)
  if (firstPrompt) parts.push(`Opening user prompt:\n"""\n${trimText(firstPrompt, 4000)}\n"""`)
  parts.push(`Conversation transcript (abbreviated):\n"""\n${trimText(transcript, 12000)}\n"""`)
  return [
    { role: "system", content: system },
    { role: "user", content: parts.join("\n\n") },
  ]
}
