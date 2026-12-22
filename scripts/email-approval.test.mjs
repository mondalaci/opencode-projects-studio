import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  EMAIL_APPROVAL_KIND,
  EMAIL_APPROVAL_TOOL,
  EMAIL_SENDER_ADDRESS,
  emailApprovalAnswer,
  emailApprovalFieldsFromAnswer,
  emailApprovalFieldsFromForm,
  emailApprovalFieldsFromInput,
  emailApprovalFormFields,
  emailApprovalFormTitle,
  emailApprovalHistory,
  isEmailApprovalForm,
  parseMailboxToken,
  splitAddressList,
  validateEmailApprovalFields,
} from "../src/utils/emailApproval.ts"
import {
  buildMimeMessage,
  getGmailAccessToken,
  gmailConfigDir,
  mimeTypeForFile,
  readAttachments,
  sendGmailMessage,
  splitAttachmentPaths,
} from "./email-approval.mjs"
import plugin from "./email-approval-plugin.ts"

function tempDir(prefix = "email-approval-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function fakeResponse(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  }
}

function writeFakeGmailConfig(dir, overrides = {}) {
  fs.writeFileSync(
    path.join(dir, "gcp-oauth.keys.json"),
    JSON.stringify({ installed: { client_id: "client-id", client_secret: "client-secret" } }),
  )
  fs.writeFileSync(
    path.join(dir, "credentials.json"),
    JSON.stringify({
      access_token: "old-access",
      refresh_token: "refresh-token",
      expiry_date: Date.now() - 60_000,
      token_type: "Bearer",
      scope: "https://www.googleapis.com/auth/gmail.send",
      ...overrides,
    }),
  )
}

function fields(overrides = {}) {
  return {
    from: EMAIL_SENDER_ADDRESS,
    to: "recipient@example.com",
    cc: "",
    bcc: "",
    subject: "Hello",
    body: "Line one\nLine two",
    attachments: "",
    ...overrides,
  }
}

test("tool input normalizes arrays and strings into the editable fields", () => {
  const fromArrays = emailApprovalFieldsFromInput({
    to: ["a@example.com", "b@example.com"],
    cc: "c@example.com",
    subject: "  Hi  ",
    body: "Body\n",
    attachments: ["/tmp/one.pdf", "/tmp/two.png"],
  })
  assert.equal(fromArrays.from, EMAIL_SENDER_ADDRESS)
  assert.equal(fromArrays.to, "a@example.com, b@example.com")
  assert.equal(fromArrays.cc, "c@example.com")
  assert.equal(fromArrays.subject, "Hi")
  assert.equal(fromArrays.body, "Body\n")
  assert.equal(fromArrays.attachments, "/tmp/one.pdf\n/tmp/two.png")
})

test("address splitting respects quoted display names and validation rejects bad mailboxes", () => {
  assert.deepEqual(splitAddressList('"Doe, John" <john@example.com>, jane@example.com; x@y.org'), [
    '"Doe, John" <john@example.com>',
    "jane@example.com",
    "x@y.org",
  ])
  assert.deepEqual(parseMailboxToken('"Doe, John" <john@example.com>'), {
    name: "Doe, John",
    address: "john@example.com",
  })
  assert.equal(parseMailboxToken("not-an-email"), null)

  assert.deepEqual(validateEmailApprovalFields(fields()), [])
  assert.match(validateEmailApprovalFields(fields({ to: "" }))[0], /To needs/)
  assert.match(validateEmailApprovalFields(fields({ to: "bad@" }))[0], /invalid address/)
  assert.match(validateEmailApprovalFields(fields({ from: "other@example.com" }))[0], /laci@monda\.hu/)
  assert.deepEqual(validateEmailApprovalFields(fields({ from: "Laci <laci@monda.hu>" })), [])
  assert.match(validateEmailApprovalFields(fields({ cc: "a@b.com, nope" }))[0], /Cc has an invalid/)
})

test("form fields, defaults, answer and detection share one contract", () => {
  const draft = fields({ to: "a@example.com, b@example.com", attachments: "/tmp/a.pdf", subject: "Report" })
  const formFields = emailApprovalFormFields(draft)
  const keys = formFields.map((field) => field.key)
  assert.deepEqual(keys, ["from", "to", "cc", "bcc", "subject", "body", "attachments", "decision"])
  assert.deepEqual(
    formFields.find((field) => field.key === "decision").options.map((option) => option.value),
    ["approve", "reject"],
  )
  assert.equal(emailApprovalFormTitle(draft), "Approve email: Report")

  const form = {
    id: "frm_test",
    sessionID: "ses_test",
    title: "Approve email",
    metadata: { kind: EMAIL_APPROVAL_KIND, sender: EMAIL_SENDER_ADDRESS },
    fields: formFields,
    state: { status: "pending" },
  }
  assert.equal(isEmailApprovalForm(form), true)
  assert.equal(isEmailApprovalForm({ metadata: { kind: "other" } }), false)
  assert.deepEqual(emailApprovalFieldsFromForm(form), draft)

  const edited = { ...draft, to: "edited@example.com", subject: "", body: "New body" }
  const answer = emailApprovalAnswer(form, edited, "approve")
  assert.deepEqual(answer, {
    from: EMAIL_SENDER_ADDRESS,
    to: "edited@example.com",
    cc: "",
    bcc: "",
    subject: "",
    body: "New body",
    attachments: "/tmp/a.pdf",
    decision: "approve",
  })
  assert.deepEqual(emailApprovalFieldsFromAnswer(answer, draft), edited)
  assert.deepEqual(emailApprovalFieldsFromAnswer({ from: "" }, draft).from, "")
})

test("history parses pending, sent, rejected and stopped tool blocks", () => {
  const pending = {
    id: "call_1",
    name: EMAIL_APPROVAL_TOOL,
    state: { status: "running", input: { to: ["a@example.com"], subject: "Hi", body: "Body" } },
    time: { created: 1 },
  }
  assert.equal(emailApprovalHistory(pending).status, "pending")
  assert.equal(emailApprovalHistory(pending).fields.to, "a@example.com")

  const sent = {
    id: "call_2",
    name: EMAIL_APPROVAL_TOOL,
    state: {
      status: "completed",
      input: {},
      content: [{ type: "text", text: "sent" }],
      metadata: {
        kind: EMAIL_APPROVAL_KIND,
        status: "sent",
        fields: fields({ to: "approved@example.com", subject: "Edited" }),
        messageID: "msg_123",
        threadID: "thr_1",
        requestedAt: 10,
        decidedAt: 20,
        sentAt: 30,
      },
    },
    time: { created: 1 },
  }
  const sentHistory = emailApprovalHistory(sent)
  assert.equal(sentHistory.status, "sent")
  assert.equal(sentHistory.fields.to, "approved@example.com")
  assert.equal(sentHistory.fields.subject, "Edited")
  assert.equal(sentHistory.messageID, "msg_123")
  assert.equal(sentHistory.sentAt, 30)

  const rejected = {
    ...sent,
    state: {
      status: "completed",
      input: {},
      content: [{ type: "text", text: "rejected" }],
      metadata: { kind: EMAIL_APPROVAL_KIND, status: "rejected", reason: "rejected", fields: fields() },
    },
  }
  assert.equal(emailApprovalHistory(rejected).status, "rejected")
  assert.equal(emailApprovalHistory(rejected).reason, "rejected")

  const stopped = {
    ...pending,
    state: { status: "error", input: { to: "a@example.com" }, error: { type: "aborted", message: "stopped" } },
  }
  assert.equal(emailApprovalHistory(stopped).status, "cancelled")
})

test("MIME message is plain text, header-safe and RFC 2047 for non-ASCII subjects", () => {
  const message = buildMimeMessage({
    from: `"Laci" <${EMAIL_SENDER_ADDRESS}>`,
    to: "a@example.com, \"Doe, John\" <john@example.com>",
    cc: "cc@example.com",
    bcc: "",
    subject: "Hello\r\nBcc: injected@example.com",
    body: "Ünïcode body\r\nsecond line",
    date: new Date("2026-01-02T03:04:05Z"),
  })
  assert.match(message, /^From: "Laci" <laci@monda\.hu>\r\n/)
  assert.match(message, /To: a@example\.com, "Doe, John" <john@example\.com>\r\n/)
  assert.match(message, /Cc: cc@example\.com\r\n/)
  assert.doesNotMatch(message, /^Bcc:/m)
  assert.match(message, /Subject: Hello Bcc: injected@example\.com\r\n/)
  const sections = message.split("\r\n\r\n")
  const body = sections[sections.length - 1]
  assert.equal(Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8"), "Ünïcode body\r\nsecond line")

  const unicode = buildMimeMessage({
    from: EMAIL_SENDER_ADDRESS,
    to: "a@example.com",
    cc: "",
    bcc: "",
    subject: "Rendelés visszaigazolása",
    body: "ok",
  })
  const subjectHeader = /^Subject: (.+)$/m.exec(unicode.replace(/\r\n /g, ""))[1]
  assert.match(subjectHeader, /^=\?UTF-8\?B\?/)
  const encoded = subjectHeader.replace(/^=\?UTF-8\?B\?/, "").replace(/\?=$/, "")
  assert.equal(Buffer.from(encoded, "base64").toString("utf8"), "Rendelés visszaigazolása")
})

test("attachments are read from disk, typed by extension and wrapped in multipart/mixed", () => {
  const dir = tempDir()
  try {
    const file = path.join(dir, "report.pdf")
    fs.writeFileSync(file, Buffer.from("%PDF-1.4\nhello"))
    assert.deepEqual(splitAttachmentPaths(`${file}\n\n  ${file}  `), [file, file])
    assert.equal(mimeTypeForFile("report.pdf"), "application/pdf")
    assert.equal(mimeTypeForFile("blob.unknown"), "application/octet-stream")
    const attachments = readAttachments(`${file}\n${file}`)
    assert.equal(attachments.length, 2)
    assert.equal(attachments[0].filename, "report.pdf")
    assert.equal(attachments[0].mimeType, "application/pdf")

    const message = buildMimeMessage({
      from: EMAIL_SENDER_ADDRESS,
      to: "a@example.com",
      cc: "",
      bcc: "",
      subject: "With attachment",
      body: "See attached.",
      attachments: [attachments[0]],
      boundary: "BOUNDARY",
    })
    assert.match(message, /Content-Type: multipart\/mixed; boundary="BOUNDARY"/)
    assert.match(message, /Content-Disposition: attachment; filename="report\.pdf"/)
    assert.match(message, /--BOUNDARY--/)
    assert.throws(() => readAttachments(path.join(dir, "missing.txt")), /Attachment not found/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("token refresh saves new credentials without dropping the refresh token", async () => {
  const dir = tempDir()
  try {
    const now = Date.now()
    writeFakeGmailConfig(dir, { expiry_date: now - 60_000 })
    const calls = []
    const token = await getGmailAccessToken({
      configDir: dir,
      fetchImpl: async (url, options) => {
        calls.push({ url, options })
        return fakeResponse(200, {
          access_token: "new-access",
          expires_in: 3600,
          token_type: "Bearer",
        })
      },
      now,
    })
    assert.equal(token, "new-access")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, "https://oauth2.googleapis.com/token")
    assert.match(calls[0].options.body, /grant_type=refresh_token/)
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"))
    assert.equal(saved.access_token, "new-access")
    assert.equal(saved.refresh_token, "refresh-token")
    assert.equal(saved.expiry_date, now + 3600_000)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("an unexpired access token is reused; gmailConfigDir honours MCP_CONFIG_DIR", async () => {
  const dir = tempDir()
  try {
    writeFakeGmailConfig(dir, { access_token: "still-good", expiry_date: Date.now() + 3_600_000 })
    let called = false
    const token = await getGmailAccessToken({
      configDir: dir,
      fetchImpl: async () => {
        called = true
        throw new Error("should not refresh")
      },
    })
    assert.equal(token, "still-good")
    assert.equal(called, false)
    assert.equal(gmailConfigDir({ MCP_CONFIG_DIR: dir }), path.resolve(dir))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("sendGmailMessage passes the approved fields and attachment through the Gmail API", async () => {
  const dir = tempDir()
  try {
    writeFakeGmailConfig(dir, { access_token: "valid-token", expiry_date: Date.now() + 3_600_000 })
    const attachment = path.join(dir, "note.txt")
    fs.writeFileSync(attachment, "attachment content")
    const requests = []
    const sent = await sendGmailMessage({
      fields: fields({ subject: "Approved subject", attachments: attachment }),
      threadId: "thr_existing",
      configDir: dir,
      fetchImpl: async (url, options) => {
        requests.push({ url, options })
        assert.equal(url, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send")
        assert.equal(options.method, "POST")
        assert.equal(options.headers.authorization, "Bearer valid-token")
        return fakeResponse(200, { id: "msg_456", threadId: "thr_existing", labelIds: ["SENT"] })
      },
    })
    assert.equal(requests.length, 1)
    const payload = JSON.parse(requests[0].options.body)
    assert.equal(payload.threadId, "thr_existing")
    const raw = Buffer.from(payload.raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    assert.match(raw, /^From: laci@monda\.hu\r\n/m)
    assert.match(raw, /^To: recipient@example\.com\r\n/m)
    assert.match(raw, /^Subject: Approved subject\r\n/m)
    assert.match(raw, /Content-Disposition: attachment; filename="note\.txt"/)
    assert.match(raw, /YXR0YWNobWVudCBjb250ZW50/)
    assert.equal(sent.id, "msg_456")
    assert.equal(sent.threadId, "thr_existing")
    assert.equal(sent.attachments[0].filename, "note.txt")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("sendGmailMessage refuses invalid approved fields before touching the network", async () => {
  const dir = tempDir()
  try {
    writeFakeGmailConfig(dir, { access_token: "valid-token", expiry_date: Date.now() + 3_600_000 })
    let called = false
    await assert.rejects(
      sendGmailMessage({
        fields: fields({ from: "someone@example.com" }),
        configDir: dir,
        fetchImpl: async () => {
          called = true
          return fakeResponse(200, { id: "should-not-happen" })
        },
      }),
      /From must be laci@monda\.hu/,
    )
    assert.equal(called, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

async function registeredTool() {
  const added = []
  const context = {
    session: { get: async () => ({ location: { directory: "/tmp" } }) },
    tool: {
      transform: async (callback) => {
        callback({ add: (tool) => added.push(tool) })
        return { dispose: async () => {} }
      },
    },
  }
  await plugin.setup(context)
  return added[0]
}

test("the plugin registers send_email with the expected schema", async () => {
  const tool = await registeredTool()
  assert.equal(plugin.id, "laci.email-approval")
  assert.equal(tool.name, EMAIL_APPROVAL_TOOL)
  assert.deepEqual(tool.input.required, ["to", "body"])
  assert.equal(typeof tool.execute, "function")
  assert.match(tool.description, /instead of gmail_send_message/)
})

test("the plugin opens the form, uses the approved edits, and sends through Gmail", async () => {
  const dir = tempDir()
  const originalFetch = globalThis.fetch
  const originalEnv = {
    OPENCODE_SERVICE_FILE: process.env.OPENCODE_SERVICE_FILE,
    MCP_CONFIG_DIR: process.env.MCP_CONFIG_DIR,
  }
  try {
    writeFakeGmailConfig(dir, { access_token: "valid-token", expiry_date: Date.now() + 3_600_000 })
    const serviceFile = path.join(dir, "service.json")
    fs.writeFileSync(
      serviceFile,
      JSON.stringify({ url: "http://opencode.test", password: "test-password", username: "opencode" }),
    )
    process.env.OPENCODE_SERVICE_FILE = serviceFile
    process.env.MCP_CONFIG_DIR = dir

    const requests = []
    let created = null
    const edited = fields({
      to: "edited@example.com",
      subject: "Edited subject",
      body: "Edited body",
    })
    globalThis.fetch = async (url, options = {}) => {
      requests.push({ url: String(url), options })
      const target = String(url)
      if (target === "http://opencode.test/api/session/ses_test/form?location%5Bdirectory%5D=%2Ftmp") {
        created = JSON.parse(options.body)
        return fakeResponse(200, { data: { id: "frm_test" } })
      }
      if (target.startsWith("http://opencode.test/api/session/ses_test/form/frm_test")) {
        assert.equal(options.method, "GET")
        return fakeResponse(200, {
          data: { id: "frm_test", state: { status: "answered", answer: { ...edited, decision: "approve" } } },
        })
      }
      if (target === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
        assert.equal(options.headers.authorization, "Bearer valid-token")
        return fakeResponse(200, { id: "msg_e2e", threadId: "thr_e2e", labelIds: ["SENT"] })
      }
      throw new Error(`unexpected request ${target}`)
    }

    const tool = await registeredTool()
    const result = await tool.execute(
      { to: ["original@example.com"], subject: "Original", body: "Original body" },
      { sessionID: "ses_test" },
    )
    assert.equal(created.title, "Approve email: Original")
    assert.equal(created.metadata.kind, EMAIL_APPROVAL_KIND)
    assert.deepEqual(created.fields.map((field) => field.key), [
      "from",
      "to",
      "cc",
      "bcc",
      "subject",
      "body",
      "attachments",
      "decision",
    ])
    assert.equal(created.fields.find((field) => field.key === "to").default, "original@example.com")
    assert.equal(result.metadata.status, "sent")
    assert.equal(result.metadata.messageID, "msg_e2e")
    assert.equal(result.metadata.fields.to, "edited@example.com")
    assert.equal(result.metadata.fields.subject, "Edited subject")
    const gmail = requests.find((request) => request.url.includes("gmail.googleapis.com"))
    const raw = Buffer.from(JSON.parse(gmail.options.body).raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    assert.match(raw, /^To: edited@example\.com\r\n/m)
    assert.match(raw, /^Subject: Edited subject\r\n/m)
    assert.match(raw, /RWRpdGVkIGJvZHk=/)
  } finally {
    globalThis.fetch = originalFetch
    if (originalEnv.OPENCODE_SERVICE_FILE === undefined) delete process.env.OPENCODE_SERVICE_FILE
    else process.env.OPENCODE_SERVICE_FILE = originalEnv.OPENCODE_SERVICE_FILE
    if (originalEnv.MCP_CONFIG_DIR === undefined) delete process.env.MCP_CONFIG_DIR
    else process.env.MCP_CONFIG_DIR = originalEnv.MCP_CONFIG_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a Reject reply records the outcome and never calls Gmail", async () => {
  const dir = tempDir()
  const originalFetch = globalThis.fetch
  const originalService = process.env.OPENCODE_SERVICE_FILE
  try {
    const serviceFile = path.join(dir, "service.json")
    fs.writeFileSync(
      serviceFile,
      JSON.stringify({ url: "http://opencode.test", password: "test-password", username: "opencode" }),
    )
    process.env.OPENCODE_SERVICE_FILE = serviceFile
    let gmailCalled = false
    globalThis.fetch = async (url, options = {}) => {
      const target = String(url)
      if (target.includes("/form?") && options.method === "POST") {
        return fakeResponse(200, { data: { id: "frm_reject" } })
      }
      if (target.includes("/form/frm_reject")) {
        return fakeResponse(200, {
          data: {
            state: {
              status: "answered",
              answer: {
                ...fields({ to: "maybe@example.com", subject: "Nope", body: "No" }),
                decision: "reject",
              },
            },
          },
        })
      }
      if (target.includes("gmail.googleapis.com")) gmailCalled = true
      throw new Error(`unexpected request ${target}`)
    }
    const tool = await registeredTool()
    const result = await tool.execute(
      { to: "maybe@example.com", subject: "Nope", body: "No" },
      { sessionID: "ses_test" },
    )
    assert.equal(result.metadata.status, "rejected")
    assert.equal(result.metadata.reason, "rejected")
    assert.equal(result.metadata.fields.to, "maybe@example.com")
    assert.equal(gmailCalled, false)
    assert.match(result.content[0].text, /not sent/i)
  } finally {
    globalThis.fetch = originalFetch
    if (originalService === undefined) delete process.env.OPENCODE_SERVICE_FILE
    else process.env.OPENCODE_SERVICE_FILE = originalService
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
