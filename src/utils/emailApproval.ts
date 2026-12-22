import type { AssistantToolBlock, FormDetail, FormField } from "@/api/types"

/**
 * The email-approval contract shared by the agent tool and the studio widget.
 *
 * The tool opens a pending opencode form on the session that called it. Its
 * metadata marks it as an email approval, and its fields are the editable
 * draft. The studio draws a dedicated card instead of the generic question
 * card, replies with the edited values plus an approve/reject decision, and
 * the tool sends through Gmail only after an approval.
 *
 * This module deliberately has no runtime imports so the opencode plugin can
 * import the exact same validation and field helpers without crossing the
 * renderer's alias or bundler boundaries.
 */

export const EMAIL_APPROVAL_KIND = "email-approval"
export const EMAIL_APPROVAL_VERSION = 1
/** The custom tool the opencode email-approval plugin registers. */
export const EMAIL_APPROVAL_TOOL = "send_email"
/** The one mailbox the Gmail credentials belong to. */
export const EMAIL_SENDER_ADDRESS = "laci@monda.hu"

export type EmailApprovalDecision = "approve" | "reject"

export type EmailApprovalStatus = "pending" | "sent" | "rejected" | "failed" | "cancelled"

export interface EmailApprovalFields {
  from: string
  to: string
  cc: string
  bcc: string
  subject: string
  body: string
  /** Absolute file paths, one per line (or a single path). */
  attachments: string
}

export const EMAIL_APPROVAL_FIELD_KEYS: Array<keyof EmailApprovalFields> = [
  "from",
  "to",
  "cc",
  "bcc",
  "subject",
  "body",
  "attachments",
]

/** A parsed mailbox, with its optional display name stripped of quoting. */
export interface Mailbox {
  name?: string
  address: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function joinToolList(value: unknown, separator: string): string {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .join(separator)
  }
  return typeof value === "string" ? value.trim() : ""
}

/** Whether a string is a single, syntactically plausible email address. */
export function isValidEmailAddress(address: string): boolean {
  if (!address || /[\r\n\t]/.test(address)) return false
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(address)
}

/**
 * Split a comma/semicolon/newline-separated address list without breaking a
 * display name that itself contains a comma or a `<...>` pair.
 */
export function splitAddressList(value: string | null | undefined): string[] {
  const text = typeof value === "string" ? value : ""
  const tokens: string[] = []
  let current = ""
  let quote = false
  let angle = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\\" && quote && i + 1 < text.length) {
      current += ch + text[++i]
      continue
    }
    if (ch === '"') {
      quote = !quote
      current += ch
      continue
    }
    if (ch === "<" && !quote) {
      angle++
      current += ch
      continue
    }
    if (ch === ">" && !quote && angle > 0) {
      angle--
      current += ch
      continue
    }
    if (!quote && angle === 0 && (ch === "," || ch === ";" || ch === "\n" || ch === "\r")) {
      const trimmed = current.trim()
      if (trimmed) tokens.push(trimmed)
      current = ""
      continue
    }
    current += ch
  }
  const trimmed = current.trim()
  if (trimmed) tokens.push(trimmed)
  return tokens
}

/** Parse one `Name <addr>` or bare `addr` token, or null when it is not an email. */
export function parseMailboxToken(token: string | null | undefined): Mailbox | null {
  const trimmed = typeof token === "string" ? token.trim() : ""
  if (!trimmed) return null
  const bracketed = /^(.*)<([^<>]*)>\s*$/.exec(trimmed)
  let name: string | undefined
  let address: string
  if (bracketed) {
    const rawName = bracketed[1].trim()
    name = rawName
      .replace(/^"(.*)"$/, "$1")
      .replace(/\\(.)/g, "$1")
      .trim()
    address = bracketed[2].trim()
  } else {
    address = trimmed
  }
  if (!isValidEmailAddress(address)) return null
  return name ? { name, address } : { address }
}

/**
 * Why an approval cannot be sent, as human-readable messages. The widget
 * shows the first one before replying; the tool checks the reply again before
 * sending, since the approved values are authoritative and may have been
 * edited in the widget.
 */
export function validateEmailApprovalFields(
  fields: Pick<EmailApprovalFields, "from" | "to" | "cc" | "bcc">,
  sender = EMAIL_SENDER_ADDRESS,
): string[] {
  const errors: string[] = []

  const fromTokens = splitAddressList(fields.from)
  if (fromTokens.length !== 1) {
    errors.push("From must be a single email address.")
  } else {
    const from = parseMailboxToken(fromTokens[0])
    if (!from) errors.push("From is not a valid email address.")
    else if (from.address.toLowerCase() !== sender.toLowerCase()) {
      errors.push(`From must be ${sender}.`)
    }
  }

  const toTokens = splitAddressList(fields.to)
  if (toTokens.length === 0) errors.push("To needs at least one recipient.")
  else {
    const bad = toTokens.filter((token) => !parseMailboxToken(token))
    if (bad.length) errors.push(`To has an invalid address: ${bad[0]}.`)
  }

  for (const [key, label] of [
    ["cc", "Cc"],
    ["bcc", "Bcc"],
  ] as const) {
    const bad = splitAddressList(fields[key]).filter((token) => !parseMailboxToken(token))
    if (bad.length) errors.push(`${label} has an invalid address: ${bad[0]}.`)
  }

  return errors
}

/** Normalize the values a tool call supplies into the editable form fields. */
export function emailApprovalFieldsFromInput(input: Record<string, unknown> | null | undefined): EmailApprovalFields {
  const raw = input ?? {}
  const from = asString(raw.from).trim()
  return {
    from: from || EMAIL_SENDER_ADDRESS,
    to: joinToolList(raw.to, ", "),
    cc: joinToolList(raw.cc, ", "),
    bcc: joinToolList(raw.bcc, ", "),
    subject: asString(raw.subject).trim(),
    body: asString(raw.body),
    attachments: joinToolList(raw.attachments, "\n"),
  }
}

/** The editable fields a pending form opens with, from its field defaults. */
export function emailApprovalFieldsFromForm(form: FormDetail): EmailApprovalFields {
  const sender = asString(asRecord(form.metadata)?.sender, EMAIL_SENDER_ADDRESS) || EMAIL_SENDER_ADDRESS
  const fields = new Map(form.fields.map((field) => [field.key, field]))
  const value = (key: keyof EmailApprovalFields, fallback = ""): string => {
    const field = fields.get(key)
    return typeof field?.default === "string" ? field.default : fallback
  }
  return {
    from: value("from", sender),
    to: value("to"),
    cc: value("cc"),
    bcc: value("bcc"),
    subject: value("subject"),
    body: value("body"),
    attachments: value("attachments"),
  }
}

/** Read the field values out of an answered form, keeping empty edits authoritative. */
export function emailApprovalFieldsFromAnswer(
  answer: Record<string, unknown> | null | undefined,
  fallback: EmailApprovalFields,
): EmailApprovalFields {
  const raw = answer ?? {}
  const value = (key: keyof EmailApprovalFields): string =>
    typeof raw[key] === "string" ? (raw[key] as string) : fallback[key]
  return {
    from: value("from"),
    to: value("to"),
    cc: value("cc"),
    bcc: value("bcc"),
    subject: value("subject"),
    body: value("body"),
    attachments: value("attachments"),
  }
}

/**
 * The form fields the tool opens on the session. Every editable field is a
 * string so it can be edited freely; the decision is a hidden-by-our-widget
 * option field the approve/reject buttons fill in.
 */
export function emailApprovalFormFields(fields: EmailApprovalFields): Array<Record<string, unknown>> {
  const from = fields.from || EMAIL_SENDER_ADDRESS
  return [
    {
      key: "from",
      type: "string",
      title: "From",
      description: `Sender (${EMAIL_SENDER_ADDRESS})`,
      default: from,
      maxLength: 1000,
    },
    {
      key: "to",
      type: "string",
      title: "To",
      description: "Recipients, separated by commas",
      default: fields.to,
      maxLength: 4000,
    },
    {
      key: "cc",
      type: "string",
      title: "Cc",
      description: "Optional carbon copy recipients, separated by commas",
      default: fields.cc,
      maxLength: 4000,
    },
    {
      key: "bcc",
      type: "string",
      title: "Bcc",
      description: "Optional blind carbon copy recipients, separated by commas",
      default: fields.bcc,
      maxLength: 4000,
    },
    {
      key: "subject",
      type: "string",
      title: "Subject",
      description: "Subject line",
      default: fields.subject,
      maxLength: 2000,
    },
    {
      key: "body",
      type: "string",
      title: "Body",
      description: "Plain-text message body",
      default: fields.body,
    },
    {
      key: "attachments",
      type: "string",
      title: "Attachments",
      description: "Optional absolute file paths, one per line",
      default: fields.attachments,
      maxLength: 10000,
    },
    {
      key: "decision",
      type: "string",
      title: "Decision",
      description: "Approve and send, or reject this email.",
      required: true,
      options: [
        { value: "approve", label: "Approve & Send" },
        { value: "reject", label: "Reject" },
      ],
    },
  ]
}

/** The form title shown in the dock and in notifications. */
export function emailApprovalFormTitle(fields: EmailApprovalFields): string {
  const subject = fields.subject.trim()
  const to = fields.to.trim()
  const detail = subject || to || "untitled email"
  return `Approve email: ${detail.length > 100 ? `${detail.slice(0, 97)}…` : detail}`
}

/** Whether a pending form belongs to the email-approval workflow. */
export function isEmailApprovalForm(form: { metadata?: Record<string, unknown> } | null | undefined): boolean {
  return asRecord(form?.metadata)?.kind === EMAIL_APPROVAL_KIND
}

function isEmailFieldKey(key: string): key is keyof EmailApprovalFields {
  return (EMAIL_APPROVAL_FIELD_KEYS as string[]).includes(key)
}

/** The answer payload for an approve/reject decision, covering every form field. */
export function emailApprovalAnswer(
  form: FormDetail,
  fields: EmailApprovalFields,
  decision: EmailApprovalDecision,
): Record<string, unknown> {
  const answer: Record<string, unknown> = {}
  for (const field of form.fields) {
    if (field.key === "decision") {
      answer[field.key] = decision
    } else if (isEmailFieldKey(field.key)) {
      answer[field.key] = fields[field.key]
    } else {
      answer[field.key] = defaultFormValue(field)
    }
  }
  return answer
}

function defaultFormValue(field: FormField): unknown {
  if (field.type === "boolean") return typeof field.default === "boolean" ? field.default : false
  if (field.type === "multiselect") return Array.isArray(field.default) ? field.default : []
  if (field.type === "number" || field.type === "integer") {
    return typeof field.default === "number" ? field.default : 0
  }
  return typeof field.default === "string" ? field.default : ""
}

/** A settled tool block's email-approval record, as the conversation draws it. */
export interface EmailApprovalHistory {
  status: EmailApprovalStatus
  fields: EmailApprovalFields
  formID?: string
  messageID?: string
  threadID?: string
  error?: string
  /** `rejected` for the Reject button, `cancelled` when the turn was stopped. */
  reason?: string
  requestedAt?: number
  decidedAt?: number
  sentAt?: number
}

/** Whether a tool block is an email-approval call, open or settled. */
export function isEmailApprovalBlock(block: AssistantToolBlock): boolean {
  return block.name === EMAIL_APPROVAL_TOOL
}

/** Whether an email-approval call has settled, so compact view keeps its card. */
export function isFinishedEmailApproval(block: AssistantToolBlock): boolean {
  return isEmailApprovalBlock(block) && (block.state.status === "completed" || block.state.status === "error")
}

function fieldsFromRecord(value: unknown, fallback: EmailApprovalFields): EmailApprovalFields {
  const raw = asRecord(value)
  if (!raw) return { ...fallback }
  const field = (key: keyof EmailApprovalFields): string =>
    typeof raw[key] === "string" ? (raw[key] as string) : fallback[key]
  return {
    from: field("from"),
    to: field("to"),
    cc: field("cc"),
    bcc: field("bcc"),
    subject: field("subject"),
    body: field("body"),
    attachments: field("attachments"),
  }
}

/**
 * Read an email-approval tool block into the record the thread and the live
 * card draw. The tool's metadata carries the authoritative approved values
 * and outcome; the original input stands in while the call is still pending.
 */
export function emailApprovalHistory(block: AssistantToolBlock): EmailApprovalHistory | null {
  if (!isEmailApprovalBlock(block)) return null
  const state = block.state
  const input =
    state.status === "streaming"
      ? {}
      : asRecord((state as { input?: Record<string, unknown> }).input) ?? {}
  const fallback = emailApprovalFieldsFromInput(input)
  const metadata = state.status === "streaming" ? null : asRecord(state.metadata)
  const numeric = (key: string): number | undefined => {
    const value = metadata?.[key]
    return typeof value === "number" && Number.isFinite(value) ? value : undefined
  }
  const text = (key: string): string | undefined => {
    const value = metadata?.[key]
    return typeof value === "string" && value ? value : undefined
  }
  const recordedFields = fieldsFromRecord(metadata?.fields, fallback)

  if (state.status === "completed" || state.status === "error") {
    let status: EmailApprovalStatus
    if (state.status === "error") {
      const stopped = state.error?.type === "aborted" || state.error?.type === "interrupted"
      status = stopped ? "cancelled" : "failed"
    } else {
      const reported = metadata?.status
      status =
        reported === "sent" || reported === "rejected" || reported === "failed" || reported === "cancelled"
          ? reported
          : "failed"
    }
    return {
      status,
      fields: recordedFields,
      formID: text("formID"),
      messageID: text("messageID"),
      threadID: text("threadID"),
      error: text("error") ?? (state.status === "error" ? state.error?.message : undefined),
      reason: text("reason"),
      requestedAt: numeric("requestedAt"),
      decidedAt: numeric("decidedAt"),
      sentAt: numeric("sentAt"),
    }
  }

  return {
    status: "pending",
    fields: fallback,
    formID: text("formID"),
    requestedAt: numeric("requestedAt"),
  }
}
