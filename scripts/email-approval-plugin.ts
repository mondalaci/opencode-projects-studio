// Email approval as an opencode tool.
//
// An agent never sends email directly: it calls `send_email`, which opens an
// editable approval form on the calling session through opencode's form API.
// OpenCode Projects Studio draws that form as the approval widget; once Laci
// clicks Approve & Send (or Reject), the tool reads the form's answer and only
// then sends through Gmail for laci@monda.hu. The approved field values are
// authoritative, and the settle metadata keeps the sent/rejected record in the
// conversation across reloads.
//
// Types mirror @opencode/plugin locally so the file needs no package import at
// runtime, like the other local plugins in ~/.config/opencode/plugin.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  EMAIL_APPROVAL_KIND,
  EMAIL_APPROVAL_TOOL,
  EMAIL_APPROVAL_VERSION,
  EMAIL_SENDER_ADDRESS,
  emailApprovalFieldsFromAnswer,
  emailApprovalFieldsFromInput,
  emailApprovalFormFields,
  emailApprovalFormTitle,
  validateEmailApprovalFields,
  type EmailApprovalFields,
} from "../src/utils/emailApproval.ts"
import { sendGmailMessage } from "./email-approval.mjs"

interface Registration {
  dispose: () => Promise<void>
}

type ToolContent = { type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string }

interface ToolResult {
  content: ToolContent[]
  metadata?: Record<string, unknown>
}

interface ToolContext {
  sessionID: string
  signal?: AbortSignal
}

interface ToolInfo {
  name: string
  description: string
  input: Record<string, unknown>
  options?: Record<string, unknown>
  execute: (input: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>
}

interface SessionInfo {
  id?: string
  location?: { directory?: string }
}

interface Context {
  session: {
    get: (input: { sessionID: string }) => Promise<SessionInfo>
  }
  tool: {
    transform: (callback: (editor: { add: (tool: ToolInfo) => void }) => void) => Promise<Registration>
  }
}

interface OpencodeServer {
  url: string
  authorization: string
}

interface FormState {
  status: "pending" | "answered" | "cancelled"
  answer?: Record<string, unknown>
  message?: string
}

const POLL_MS = 500

function serviceFile() {
  const fromEnv = process.env.OPENCODE_SERVICE_FILE?.trim()
  if (fromEnv) return fromEnv
  const stateHome = process.env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state")
  return path.join(stateHome, "opencode", "service.json")
}

/**
 * The local opencode service's address and Basic auth, read from its own
 * service file (the same way the quiet-push plugin posts a viewed mark).
 */
function localServer(): OpencodeServer {
  const file = serviceFile()
  let info: { url?: unknown; password?: unknown; username?: unknown } | null = null
  try {
    info = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    throw new Error("Could not read the opencode service file to open the email approval form.")
  }
  const url = typeof info?.url === "string" ? info.url.replace(/\/+$/, "") : ""
  const password = typeof info?.password === "string" ? info.password : ""
  if (!url || !password) throw new Error("The opencode service file has no usable server address.")
  const username = typeof info?.username === "string" && info.username ? info.username : "opencode"
  return {
    url,
    authorization: "Basic " + Buffer.from(`${username}:${password}`).toString("base64"),
  }
}

function endpoint(server: OpencodeServer, route: string, directory?: string, extra?: Record<string, string>) {
  const url = new URL(server.url + route)
  if (directory) url.searchParams.set("location[directory]", directory)
  if (extra) for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value)
  return url.toString()
}

async function createApprovalForm(
  server: OpencodeServer,
  sessionID: string,
  directory: string | undefined,
  draft: EmailApprovalFields,
): Promise<string> {
  const response = await fetch(
    endpoint(server, `/api/session/${encodeURIComponent(sessionID)}/form`, directory),
    {
      method: "POST",
      headers: {
        authorization: server.authorization,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        title: emailApprovalFormTitle(draft),
        metadata: {
          kind: EMAIL_APPROVAL_KIND,
          version: EMAIL_APPROVAL_VERSION,
          requestedAt: Date.now(),
          sender: EMAIL_SENDER_ADDRESS,
          tool: EMAIL_APPROVAL_TOOL,
        },
        fields: emailApprovalFormFields(draft),
      }),
    },
  )
  const raw = await response.text()
  let body: Record<string, unknown> | null = null
  try {
    body = raw ? JSON.parse(raw) : null
  } catch {
    /* non-JSON error */
  }
  if (!response.ok) {
    const detail =
      (body as { error?: unknown; message?: unknown } | null)?.error ??
      (body as { error?: unknown; message?: unknown } | null)?.message ??
      raw.slice(0, 200) ??
      `HTTP ${response.status}`
    throw new Error(`Could not open the email approval form: ${String(detail)}`)
  }
  const data = (body?.data ?? body) as { id?: unknown } | null
  const formID = typeof data?.id === "string" ? data.id : ""
  if (!/^frm_/.test(formID)) throw new Error("The email approval form was created without a usable id.")
  return formID
}

async function readFormState(
  server: OpencodeServer,
  sessionID: string,
  directory: string | undefined,
  formID: string,
  signal?: AbortSignal,
): Promise<FormState | null> {
  const response = await fetch(
    endpoint(
      server,
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`,
      directory,
    ),
    {
      method: "GET",
      headers: { authorization: server.authorization, accept: "application/json" },
      signal,
    },
  )
  if (!response.ok) return null
  const raw = await response.text()
  let body: Record<string, unknown> | null = null
  try {
    body = raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
  const detail = (body?.data ?? body) as { state?: unknown } | null
  const state = detail?.state as FormState | undefined
  return state && typeof state === "object" ? state : null
}

async function cancelApprovalForm(
  server: OpencodeServer,
  sessionID: string,
  directory: string | undefined,
  formID: string,
) {
  try {
    await fetch(
      endpoint(
        server,
        `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`,
        directory,
        { message: "Email approval was cancelled." },
      ),
      {
        method: "DELETE",
        headers: { authorization: server.authorization, accept: "application/json" },
      },
    )
  } catch {
    /* best effort: the form may already have settled */
  }
}

function abortedError() {
  return new Error("Email approval was cancelled.")
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(abortedError())
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === abortedError().message)
}

function rejectedResult({
  fields,
  formID,
  requestedAt,
  decidedAt,
  reason,
}: {
  fields: EmailApprovalFields
  formID: string
  requestedAt: number
  decidedAt: number
  reason: string
}): ToolResult {
  const cancelled = reason === "cancelled"
  return {
    content: [
      {
        type: "text",
        text: cancelled
          ? "The email approval was withdrawn; the email was not sent."
          : "Laci rejected this email; it was not sent.",
      },
    ],
    metadata: {
      kind: EMAIL_APPROVAL_KIND,
      version: EMAIL_APPROVAL_VERSION,
      status: "rejected",
      reason,
      formID,
      requestedAt,
      decidedAt,
      fields,
    },
  }
}

export default {
  id: "laci.email-approval",
  async setup(context: Context) {
    const registration = await context.tool.transform((editor) => {
      editor.add({
        name: EMAIL_APPROVAL_TOOL,
        description: [
          "Request Laci's approval in OpenCode Projects Studio for an outbound email, then send it through Gmail for laci@monda.hu only if he approves.",
          "ALWAYS use this tool instead of gmail_send_message or any direct Gmail send: it opens an editable approval widget (From, To, Cc, Bcc, Subject, Body, attachments) in the current conversation and waits for Approve & Send or Reject.",
          "The approved field values are authoritative. Attachments are absolute file paths. The result reports the send outcome and Gmail message id.",
        ].join(" "),
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description: `Sender address; the only supported sender is ${EMAIL_SENDER_ADDRESS}.`,
            },
            to: {
              anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
              description: "Recipient email address(es), comma-separated or as an array.",
            },
            cc: {
              anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
              description: "Optional Cc recipients, comma-separated or as an array.",
            },
            bcc: {
              anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
              description: "Optional Bcc recipients, comma-separated or as an array.",
            },
            subject: { type: "string", description: "Subject line." },
            body: { type: "string", description: "Plain-text body." },
            attachments: {
              anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
              description: "Optional absolute file paths to attach, one per line or as an array.",
            },
            threadId: {
              type: "string",
              description: "Optional Gmail thread id to send this message into.",
            },
          },
          required: ["to", "body"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, tool) => {
          const draft = emailApprovalFieldsFromInput(input)
          const requestedAt = Date.now()
          let directory: string | undefined
          try {
            const session = await context.session.get({ sessionID: tool.sessionID })
            directory = session?.location?.directory
          } catch {
            /* the server can still resolve the session from its id */
          }
          const server = localServer()
          const formID = await createApprovalForm(server, tool.sessionID, directory, draft)

          let state: FormState | null = null
          try {
            while (true) {
              if (tool.signal?.aborted) throw abortedError()
              const current = await readFormState(server, tool.sessionID, directory, formID, tool.signal)
              if (!current) {
                // The form may have just been cancelled/expired, or a transient
                // read failed; one more read decides whether it is still there.
                await sleep(POLL_MS, tool.signal)
                const retry = await readFormState(server, tool.sessionID, directory, formID, tool.signal)
                if (!retry) {
                  await cancelApprovalForm(server, tool.sessionID, directory, formID)
                  return rejectedResult({
                    fields: draft,
                    formID,
                    requestedAt,
                    decidedAt: Date.now(),
                    reason: "cancelled",
                  })
                }
                state = retry
              } else {
                state = current
              }
              if (state.status !== "pending") break
              await sleep(POLL_MS, tool.signal)
            }
          } catch (error) {
            await cancelApprovalForm(server, tool.sessionID, directory, formID)
            if (isAbort(error)) {
              return rejectedResult({
                fields: draft,
                formID,
                requestedAt,
                decidedAt: Date.now(),
                reason: "cancelled",
              })
            }
            throw error
          }

          const decidedAt = Date.now()
          if (!state || state.status === "cancelled") {
            return rejectedResult({
              fields: draft,
              formID,
              requestedAt,
              decidedAt,
              reason: "cancelled",
            })
          }
          const answer = state.answer ?? {}
          const fields = emailApprovalFieldsFromAnswer(answer, draft)
          const decision = typeof answer.decision === "string" ? answer.decision : ""
          if (decision !== "approve") {
            return rejectedResult({
              fields,
              formID,
              requestedAt,
              decidedAt,
              reason: decision === "reject" ? "rejected" : "cancelled",
            })
          }

          try {
            const errors = validateEmailApprovalFields(fields, EMAIL_SENDER_ADDRESS)
            if (errors.length) throw new Error(errors.join(" "))
            const sent = await sendGmailMessage({
              fields,
              threadId: typeof input.threadId === "string" ? input.threadId : undefined,
            })
            const sentAt = Date.now()
            return {
              content: [
                {
                  type: "text",
                  text: `Sent the approved email to ${fields.to}${fields.subject ? ` (subject: ${fields.subject})` : ""}. Gmail message id: ${sent.id}.`,
                },
              ],
              metadata: {
                kind: EMAIL_APPROVAL_KIND,
                version: EMAIL_APPROVAL_VERSION,
                status: "sent",
                formID,
                requestedAt,
                decidedAt,
                sentAt,
                fields,
                messageID: sent.id,
                threadID: sent.threadId ?? undefined,
                attachments: sent.attachments,
              },
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return {
              content: [
                {
                  type: "text",
                  text: `The email was approved but NOT sent: ${message}`,
                },
              ],
              metadata: {
                kind: EMAIL_APPROVAL_KIND,
                version: EMAIL_APPROVAL_VERSION,
                status: "failed",
                formID,
                requestedAt,
                decidedAt,
                fields,
                error: message,
              },
            }
          }
        },
      })
    })

    return async () => {
      await registration.dispose()
    }
  },
}
