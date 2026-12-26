import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  isSubstantivePrompt,
  normalizeAssessment,
  normalizeGeneratedTitle,
  openRouterModel,
  parseTitleJson,
  titleMaterial,
} from "./session-title-core.mjs"
import { assessTitle, generateTitle, loadTitleSettings } from "./session-title.mjs"

test("trivial errands do not count as substantive title prompts", () => {
  assert.equal(isSubstantivePrompt("push"), false)
  assert.equal(isSubstantivePrompt("Push all changes."), false)
  assert.equal(isSubstantivePrompt("thanks"), false)
  assert.equal(isSubstantivePrompt("yes"), false)
  assert.equal(isSubstantivePrompt("put a newline after the info block"), true)
  assert.equal(isSubstantivePrompt("why does the launcher not open?"), true)
})

test("title material extracts prompts and visible replies and keeps the arc when abbreviating", () => {
  const messages = [
    { type: "user", text: "first prompt" },
    { type: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "first reply" }] },
    ...Array.from({ length: 30 }, (_, i) => ({ type: "user", text: `follow-up ${i} ${"x".repeat(80)}` })),
    { type: "assistant", content: [{ type: "text", text: "final reply" }] },
  ]
  const material = titleMaterial(messages, { maxChars: 420 })
  assert.equal(material.firstPrompt, "first prompt")
  assert.equal(material.prompts.length, 31)
  assert.match(material.transcript, /^User: first prompt/)
  assert.match(material.transcript, /final reply/)
  assert.match(material.transcript, /earlier turns omitted/)
  assert.doesNotMatch(material.transcript, /hidden/)
})

test("model JSON parsing tolerates fences and surrounding prose", () => {
  assert.deepEqual(parseTitleJson('```json\n{"adequate":false,"waitTurns":2}\n```'), {
    adequate: false,
    waitTurns: 2,
  })
  assert.deepEqual(parseTitleJson('Sure: {"title":"Chrome tab handoff"} done'), {
    title: "Chrome tab handoff",
  })
  assert.deepEqual(parseTitleJson("not json"), {})
})

test("assessment and title normalization bound the model output", () => {
  assert.deepEqual(normalizeAssessment({ adequate: false, waitTurns: 9, reason: " narrow " }), {
    adequate: false,
    waitTurns: 3,
    reason: "narrow",
  })
  assert.deepEqual(normalizeAssessment({ adequate: true, waitTurns: 2 }), {
    adequate: true,
    waitTurns: 0,
    reason: "",
  })
  assert.equal(normalizeAssessment({ adequate: false, waitTurns: 0 }).waitTurns, 1)
  assert.equal(normalizeGeneratedTitle({ title: ' "Chrome tab handoff." ' }), "Chrome tab handoff")
  assert.equal(normalizeGeneratedTitle({ title: "`Gmail message-ID prefill`" }), "Gmail message-ID prefill")
  assert.equal(normalizeGeneratedTitle({ title: "" }), "")
  assert.equal(openRouterModel("openrouter/deepseek/deepseek-v4.1-flash"), "deepseek/deepseek-v4.1-flash")
})

test("settings read opencode auth and optional retitle config", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "session-title-test-"))
  try {
    fs.mkdirSync(path.join(root, ".config", "opencode"), { recursive: true })
    fs.mkdirSync(path.join(root, ".local", "share", "opencode"), { recursive: true })
    fs.writeFileSync(
      path.join(root, ".local", "share", "opencode", "auth.json"),
      JSON.stringify({ openrouter: { type: "api", key: "sk-test" } }),
    )
    fs.writeFileSync(
      path.join(root, ".config", "opencode", "retitle.json"),
      JSON.stringify({ model: "openrouter/test/model", timeoutMs: 1234 }),
    )
    const settings = loadTitleSettings({ HOME: root })
    assert.equal(settings.apiKey, "sk-test")
    assert.equal(settings.model, "test/model")
    assert.equal(settings.timeoutMs, 1234)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("assessTitle and generateTitle call the model and normalize its JSON", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body, auth: init.headers.Authorization })
    const content = calls.length === 1
      ? JSON.stringify({ adequate: false, waitTurns: 2, reason: "continuation prompt" })
      : JSON.stringify({ ready: true, title: '"Chrome tab and Gmail handoff."' })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    }
  }
  const settings = { url: "https://example.test/chat", model: "test/model", apiKey: "sk-test", timeoutMs: 500 }
  const verdict = await assessTitle({
    title: "Gmail message ID in prompt",
    firstPrompt: "can you also extract gmail message id?",
    settings,
    fetchImpl,
  })
  assert.deepEqual(verdict, { adequate: false, waitTurns: 2, reason: "continuation prompt" })
  assert.equal(calls[0].body.model, "test/model")
  assert.equal(calls[0].auth, "Bearer sk-test")

  const generated = await generateTitle({
    currentTitle: "Gmail message ID in prompt",
    firstPrompt: "can you also extract gmail message id?",
    transcript: "User: can you also extract gmail message id?\n\nAssistant: implemented the extension",
    settings,
    fetchImpl,
  })
  assert.deepEqual(generated, { ready: true, title: "Chrome tab and Gmail handoff" })
  assert.match(calls[1].body.messages[1].content, /Conversation transcript/)
})

test("generateTitle reports a not-ready answer and respects force mode", async () => {
  const settings = { url: "https://example.test/chat", model: "test/model", apiKey: "sk-test", timeoutMs: 500 }
  let answer = JSON.stringify({ ready: false, title: "" })
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: answer } }] }),
  })
  assert.deepEqual(
    await generateTitle({ firstPrompt: "fix it", transcript: "User: fix it", settings, fetchImpl }),
    { ready: false, title: "" },
  )
  answer = JSON.stringify({ title: "Fix the launcher startup" })
  const forced = await generateTitle({
    firstPrompt: "fix it",
    transcript: "User: fix it",
    readyGate: false,
    settings,
    fetchImpl,
  })
  assert.deepEqual(forced, { ready: true, title: "Fix the launcher startup" })
  answer = JSON.stringify({ ready: false, title: "" })
  await assert.rejects(
    generateTitle({ firstPrompt: "fix it", transcript: "User: fix it", readyGate: false, settings, fetchImpl }),
    /no usable title/,
  )
})
