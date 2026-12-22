/**
 * The sender half of the email-approval workflow.
 *
 * The opencode plugin calls this only after Laci clicks Approve & Send in the
 * studio. It reuses the Gmail MCP's own OAuth client files
 * (`~/.config/gmail-mcp/gcp-oauth.keys.json` and `credentials.json`) and talks
 * to the Gmail REST API directly, so no second login or dependency is needed.
 * Nothing here ever logs or returns a token, client secret, or refresh token.
 *
 * The MIME builder and the Gmail transport are injectable/fetch-based so the
 * tests can exercise the full path against a mocked network and temporary
 * credential files without sending a real email.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  EMAIL_APPROVAL_FIELD_KEYS,
  EMAIL_APPROVAL_KIND,
  EMAIL_APPROVAL_VERSION,
  EMAIL_SENDER_ADDRESS,
  emailApprovalFieldsFromInput,
  parseMailboxToken,
  splitAddressList,
  validateEmailApprovalFields,
} from "../src/utils/emailApproval.ts"

export {
  EMAIL_APPROVAL_FIELD_KEYS,
  EMAIL_APPROVAL_KIND,
  EMAIL_APPROVAL_VERSION,
  EMAIL_SENDER_ADDRESS,
  emailApprovalFieldsFromInput,
}

/** Gmail caps a message around 25 MB; leave room for base64 and MIME overhead. */
const MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024
const MAX_TOTAL_ATTACHMENT_BYTES = 18 * 1024 * 1024
const TOKEN_SKEW_MS = 60_000
const GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"

/** MIME types for the file types attachments usually carry. */
const MIME_TYPES = {
  ".7z": "application/x-7z-compressed",
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".eml": "message/rfc822",
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".ics": "text/calendar",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".svg": "image/svg+xml",
  ".tar": "application/x-tar",
  ".txt": "text/plain",
  ".webp": "image/webp",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip",
}

export function mimeTypeForFile(filename) {
  return MIME_TYPES[path.extname(filename).toLowerCase()] ?? "application/octet-stream"
}

/** Where the Gmail MCP keeps its OAuth files, matching the launcher's config. */
export function gmailConfigDir(env = process.env, homedir = os.homedir()) {
  const configured = env.MCP_CONFIG_DIR?.trim()
  if (configured) return path.resolve(configured)
  const current = path.join(homedir, ".config", "gmail-mcp")
  if (fs.existsSync(current)) return current
  const legacy = path.join(homedir, ".gmail-mcp")
  return fs.existsSync(legacy) ? legacy : current
}

/** One attachment path per line; a single path or an array is accepted too. */
export function splitAttachmentPaths(value) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
  }
  if (typeof value !== "string") return []
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function expandHome(file, homedir) {
  if (file === "~") return homedir
  if (file.startsWith("~/")) return path.join(homedir, file.slice(2))
  return file
}

/**
 * Read the attachment files named in the approved fields. Missing files and
 * over-limit totals fail before anything is encoded or sent.
 */
export function readAttachments(value, options = {}) {
  const readFileSync = options.readFileSync ?? fs.readFileSync
  const statSync = options.statSync ?? fs.statSync
  const homedir = options.homedir ?? os.homedir()
  const attachments = []
  let total = 0
  for (const raw of splitAttachmentPaths(value)) {
    const full = path.resolve(expandHome(raw, homedir))
    let stat
    try {
      stat = statSync(full)
    } catch {
      throw new Error(`Attachment not found: ${raw}`)
    }
    if (!stat.isFile()) throw new Error(`Attachment is not a file: ${raw}`)
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment is too large (limit 18 MB): ${raw}`)
    }
    total += stat.size
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new Error("Attachments together exceed the 18 MB limit.")
    }
    const content = readFileSync(full)
    attachments.push({
      path: full,
      filename: path.basename(full),
      mimeType: mimeTypeForFile(full),
      size: content.length,
      content,
    })
  }
  return attachments
}

function cleanHeader(value) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
}

function encodeUnstructured(value) {
  const clean = cleanHeader(value)
  if (!clean) return ""
  if (/^[\x20-\x7E]*$/.test(clean) && clean.length <= 900) return clean
  // RFC 2047 base64 encoded words, split on UTF-8 boundaries.
  const bytes = Buffer.from(clean, "utf8")
  const chunks = []
  for (let at = 0; at < bytes.length; at += 45) {
    chunks.push(bytes.subarray(at, at + 45).toString("base64"))
  }
  return chunks.map((chunk) => `=?UTF-8?B?${chunk}?=`).join("\r\n ")
}

function formatMailbox(token) {
  const parsed = parseMailboxToken(token)
  if (!parsed) throw new Error(`Invalid email address: ${token}`)
  const name = cleanHeader(parsed.name)
  if (!name) return parsed.address
  if (/[\x00-\x1F\x7F-\uFFFF]/.test(name)) {
    const encoded = `=?UTF-8?B?${Buffer.from(name, "utf8").toString("base64")}?=`
    return `${encoded} <${parsed.address}>`
  }
  const escaped = name.replace(/(["\\])/g, "\\$1")
  return `"${escaped}" <${parsed.address}>`
}

function formatAddressList(value) {
  const tokens = splitAddressList(value)
  if (!tokens.length) return ""
  return tokens.map(formatMailbox).join(", ")
}

function base64Lines(buffer) {
  const encoded = Buffer.from(buffer).toString("base64")
  const lines = []
  for (let at = 0; at < encoded.length; at += 76) lines.push(encoded.slice(at, at + 76))
  return lines.join("\r\n")
}

/** A safe attachment filename for Content-Type name / Content-Disposition. */
function attachmentHeaderParams(filename) {
  const clean = cleanHeader(filename).replace(/[\x00-\x1F\x7F]/g, "") || "attachment"
  const ascii = clean.replace(/[^\x20-\x7E]/g, "_").replace(/(["\\])/g, "\\$1")
  const base = `filename="${ascii}"`
  if (ascii === clean) return base
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${base}; filename*=UTF-8''${encoded}`
}

/**
 * Build an RFC 2822 message, CRLF-delimited, with UTF-8 body and optional
 * base64 attachments. Pure: no clock besides the supplied date, no I/O.
 */
export function buildMimeMessage({
  from,
  to,
  cc,
  bcc,
  subject,
  body,
  attachments = [],
  date = new Date(),
  boundary,
}) {
  const fromHeader = formatMailbox(from)
  const toHeader = formatAddressList(to)
  if (!toHeader) throw new Error("At least one To recipient is required.")
  const headers = [
    `From: ${fromHeader}`,
    `To: ${toHeader}`,
  ]
  const ccHeader = formatAddressList(cc)
  if (ccHeader) headers.push(`Cc: ${ccHeader}`)
  const bccHeader = formatAddressList(bcc)
  if (bccHeader) headers.push(`Bcc: ${bccHeader}`)
  const subjectHeader = encodeUnstructured(subject)
  headers.push(`Subject: ${subjectHeader}`)
  headers.push(`Date: ${date.toUTCString()}`)
  headers.push("MIME-Version: 1.0")

  const bodyPart = [
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(Buffer.from(String(body ?? ""), "utf8")),
  ].join("\r\n")

  if (!attachments.length) {
    return [headers.join("\r\n"), "", bodyPart, ""].join("\r\n")
  }

  const mixedBoundary =
    boundary ||
    `----=_EmailApproval_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`
  headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`)
  const parts = [
    headers.join("\r\n"),
    "",
    `--${mixedBoundary}`,
    bodyPart,
  ]
  for (const attachment of attachments) {
    const filename = attachment.filename || path.basename(attachment.path || "attachment")
    const mimeType = attachment.mimeType || mimeTypeForFile(filename)
    const content = Buffer.isBuffer(attachment.content)
      ? attachment.content
      : Buffer.from(attachment.content ?? Buffer.alloc(0))
    const asciiFilename = cleanHeader(filename)
      .replace(/[^\x20-\x7E]/g, "_")
      .replace(/(["\\])/g, "\\$1")
    parts.push(
      `--${mixedBoundary}`,
      `Content-Type: ${mimeType}; name="${asciiFilename}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; ${attachmentHeaderParams(filename)}`,
      "",
      base64Lines(content),
    )
  }
  parts.push(`--${mixedBoundary}--`, "")
  return parts.join("\r\n")
}

function readJsonFile(file, readFileSync) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function oauthClient(file, credentialsFile, readFileSync) {
  const raw = readJsonFile(file, readFileSync)
  if (!raw || typeof raw !== "object") throw new Error("Gmail OAuth client file is missing or unreadable.")
  const section = raw.installed ?? raw.web ?? raw
  const clientId = typeof section.client_id === "string" ? section.client_id : ""
  const clientSecret = typeof section.client_secret === "string" ? section.client_secret : ""
  if (!clientId || !clientSecret) throw new Error("Gmail OAuth client file does not contain client credentials.")
  const credentials = readJsonFile(credentialsFile, readFileSync)
  if (!credentials || typeof credentials !== "object") {
    throw new Error("Gmail credentials are missing or unreadable. Authenticate the Gmail MCP first.")
  }
  return { clientId, clientSecret, credentials }
}

/**
 * Get a usable Gmail access token, refreshing and saving it through the same
 * credentials file the Gmail MCP uses when the stored token has expired.
 */
export async function getGmailAccessToken({
  configDir = gmailConfigDir(),
  fetchImpl = globalThis.fetch,
  readFileSync = fs.readFileSync,
  writeFileSync = fs.writeFileSync,
  now = Date.now(),
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("No fetch implementation is available.")
  const keysFile = path.join(configDir, "gcp-oauth.keys.json")
  const credentialsFile = path.join(configDir, "credentials.json")
  const { clientId, clientSecret, credentials } = oauthClient(keysFile, credentialsFile, readFileSync)
  const accessToken = typeof credentials.access_token === "string" ? credentials.access_token : ""
  const expiryDate = typeof credentials.expiry_date === "number" ? credentials.expiry_date : 0
  if (accessToken && expiryDate > now + TOKEN_SKEW_MS) return accessToken

  const refreshToken = typeof credentials.refresh_token === "string" ? credentials.refresh_token : ""
  if (!refreshToken) throw new Error("Gmail credentials have no refresh token. Re-authenticate the Gmail MCP.")
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }).toString(),
  })
  const raw = await response.text()
  let payload = {}
  try {
    payload = raw ? JSON.parse(raw) : {}
  } catch {
    /* non-JSON error body */
  }
  if (!response.ok || typeof payload.access_token !== "string") {
    const reason = payload.error_description || payload.error || `HTTP ${response.status}`
    throw new Error(`Could not refresh Gmail access token: ${reason}`)
  }
  const next = {
    ...credentials,
    ...payload,
    refresh_token: typeof payload.refresh_token === "string" ? payload.refresh_token : refreshToken,
    expiry_date:
      typeof payload.expires_in === "number" ? now + payload.expires_in * 1000 : payload.expiry_date ?? now,
  }
  delete next.error
  delete next.error_description
  try {
    writeFileSync(credentialsFile, JSON.stringify(next, null, 2))
  } catch {
    /* the token is still usable for this send even if saving it failed */
  }
  return payload.access_token
}

function parseGmailError(raw, status) {
  try {
    const parsed = JSON.parse(raw)
    const message = parsed?.error?.message ?? parsed?.error_description ?? parsed?.error
    if (typeof message === "string" && message) return message.slice(0, 300)
  } catch {
    /* fall through */
  }
  return `HTTP ${status}${raw ? `: ${raw.slice(0, 200)}` : ""}`
}

function base64Url(value) {
  return Buffer.from(value, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/**
 * Send an approved email through Gmail for the authenticated mailbox
 * (laci@monda.hu). The caller must have an approval; the fields passed here
 * are the authoritative edited values from the studio widget.
 */
export async function sendGmailMessage({
  fields,
  threadId,
  configDir = gmailConfigDir(),
  fetchImpl = globalThis.fetch,
  readFileSync = fs.readFileSync,
  statSync = fs.statSync,
  writeFileSync = fs.writeFileSync,
  homedir = os.homedir(),
  now = Date.now(),
  date = new Date(now),
} = {}) {
  if (!fields || typeof fields !== "object") throw new Error("Approved email fields are missing.")
  const errors = validateEmailApprovalFields(fields, EMAIL_SENDER_ADDRESS)
  if (errors.length) throw new Error(errors.join(" "))
  const attachments = readAttachments(fields.attachments, { readFileSync, statSync, homedir })
  const rawMessage = buildMimeMessage({
    from: fields.from,
    to: fields.to,
    cc: fields.cc,
    bcc: fields.bcc,
    subject: fields.subject,
    body: fields.body,
    attachments,
    date,
  })
  const accessToken = await getGmailAccessToken({
    configDir,
    fetchImpl,
    readFileSync,
    writeFileSync,
    now,
  })
  const body = { raw: base64Url(rawMessage) }
  if (typeof threadId === "string" && threadId.trim()) body.threadId = threadId.trim()
  const response = await fetchImpl(GMAIL_SEND_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  })
  const raw = await response.text()
  if (!response.ok) {
    throw new Error(`Gmail send failed (HTTP ${response.status}): ${parseGmailError(raw, response.status)}`)
  }
  let payload = {}
  try {
    payload = raw ? JSON.parse(raw) : {}
  } catch {
    /* ignore */
  }
  if (typeof payload.id !== "string" || !payload.id) {
    throw new Error("Gmail accepted the send but returned no message id.")
  }
  return {
    id: payload.id,
    threadId: typeof payload.threadId === "string" ? payload.threadId : body.threadId ?? null,
    labelIds: Array.isArray(payload.labelIds) ? payload.labelIds : [],
    rawBytes: Buffer.byteLength(rawMessage, "utf8"),
    attachments: attachments.map(({ path: filePath, filename, mimeType, size }) => ({
      path: filePath,
      filename,
      mimeType,
      size,
    })),
  }
}
