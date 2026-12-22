<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue"
import { Check, CircleAlert, Mail, Pencil, Send, X } from "lucide-vue-next"
import type { FormDetail } from "@/api/types"
import { useApp } from "@/stores/app"
import {
  EMAIL_APPROVAL_FIELD_KEYS,
  EMAIL_SENDER_ADDRESS,
  emailApprovalAnswer,
  emailApprovalFieldsFromForm,
  isEmailApprovalForm,
  validateEmailApprovalFields,
  type EmailApprovalDecision,
  type EmailApprovalFields,
} from "@/utils/emailApproval"
import ShortcutBadge from "./ShortcutBadge.vue"
import Spinner from "./Spinner.vue"

/**
 * The live review card for one pending email approval.
 *
 * Every field is editable, and the values submitted here are authoritative:
 * the tool sends exactly these (after a final validation) rather than the
 * original draft. Edits are saved in localStorage per form id, so a studio
 * reload does not lose what was typed while the approval was pending.
 */
const props = defineProps<{ form: FormDetail }>()
const app = useApp()
const { replyForm } = app
const { pendingForms, pendingPermissions } = app.chat

const storageKey = computed(() => `opencode-projects-studio.email-approval.${props.form.id}`)

function loadFields(): EmailApprovalFields {
  const defaults = emailApprovalFieldsFromForm(props.form)
  try {
    const raw = localStorage.getItem(storageKey.value)
    if (!raw) return defaults
    const saved = JSON.parse(raw) as Record<string, unknown>
    if (!saved || typeof saved !== "object") return defaults
    for (const key of EMAIL_APPROVAL_FIELD_KEYS) {
      if (typeof saved[key] === "string") defaults[key] = saved[key] as string
    }
  } catch {
    /* corrupt or unavailable storage: start from the form's own defaults */
  }
  return defaults
}

const fields = reactive<EmailApprovalFields>(loadFields())
/** The compact read-only draft is the default; the pencil toggles the editor. */
const editing = ref(false)
const submitting = ref<EmailApprovalDecision | null>(null)
const error = ref<string | null>(null)

watch(
  fields,
  () => {
    try {
      localStorage.setItem(storageKey.value, JSON.stringify(fields))
    } catch {
      /* storage unavailable: edits still work for this render */
    }
  },
  { deep: true },
)

watch(
  () => props.form.id,
  () => {
    Object.assign(fields, loadFields())
    editing.value = false
    error.value = null
    submitting.value = null
  },
)

function clearDraft() {
  try {
    localStorage.removeItem(storageKey.value)
  } catch {
    /* ignore */
  }
}

async function send(decision: EmailApprovalDecision) {
  if (submitting.value) return
  error.value = null
  if (decision === "approve") {
    const issues = validateEmailApprovalFields(fields)
    if (issues.length) {
      error.value = issues.join(" ")
      return
    }
  }
  submitting.value = decision
  try {
    const answer = emailApprovalAnswer(props.form, { ...fields }, decision)
    await replyForm(props.form.sessionID, props.form.id, answer)
    clearDraft()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    submitting.value = null
  }
}

/**
 * Approve with Ctrl+Enter and reject with Ctrl+N, the dock's usual submit and
 * No chords. Only the first pending email approval (and only when no question,
 * permission or modal is waiting) claims them; the card's editable fields keep
 * ordinary Enter, Ctrl+Y redo and other text shortcuts for themselves.
 */
function shortcutsActive(): boolean {
  if (!isEmailApprovalForm(props.form)) return false
  const forms = pendingForms.value
  if (pendingPermissions.value.length) return false
  if (forms.some((form) => !isEmailApprovalForm(form))) return false
  return forms.find(isEmailApprovalForm)?.id === props.form.id
}

function onKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.repeat) return
  const ctrl = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
  if (!ctrl) return
  if (!shortcutsActive()) return
  if (document.querySelector('[role="alertdialog"], [role="dialog"][aria-modal="true"]')) return
  if (event.code === "Enter" || event.code === "NumpadEnter") {
    event.preventDefault()
    event.stopPropagation()
    void send("approve")
  } else if (event.code === "KeyN") {
    event.preventDefault()
    event.stopPropagation()
    void send("reject")
  }
}

onMounted(() => window.addEventListener("keydown", onKeyDown, true))
onBeforeUnmount(() => window.removeEventListener("keydown", onKeyDown, true))
</script>

<template>
  <section class="email-card" aria-label="Email approval">
    <div class="card-head">
      <Mail :size="16" class="icon-accent" />
      <span>Email approval</span>
      <div class="head-actions">
        <button
          class="edit-toggle"
          type="button"
          :disabled="submitting !== null"
          :aria-expanded="editing"
          :aria-label="editing ? 'Hide editor' : 'Edit draft'"
          :title="editing ? 'Hide editor' : 'Edit draft'"
          @click="editing = !editing"
        >
          <Check v-if="editing" :size="13" />
          <Pencil v-else :size="13" />
          <span>{{ editing ? "Done" : "Edit" }}</span>
        </button>
        <span class="pending-badge">Pending</span>
      </div>
    </div>
    <p class="intro">
      <template v-if="editing">
        Edit anything that needs changing, then approve to send from
        <strong>{{ fields.from || EMAIL_SENDER_ADDRESS }}</strong>.
      </template>
      <template v-else>
        Review the draft below, or edit it before approving to send from
        <strong>{{ fields.from || EMAIL_SENDER_ADDRESS }}</strong>.
      </template>
    </p>

    <dl v-if="!editing" class="draft-fields">
      <div v-if="fields.from" class="draft-field">
        <dt>From</dt>
        <dd>{{ fields.from }}</dd>
      </div>
      <div class="draft-field">
        <dt>To</dt>
        <dd>{{ fields.to || "—" }}</dd>
      </div>
      <div v-if="fields.cc" class="draft-field">
        <dt>Cc</dt>
        <dd>{{ fields.cc }}</dd>
      </div>
      <div v-if="fields.bcc" class="draft-field">
        <dt>Bcc</dt>
        <dd>{{ fields.bcc }}</dd>
      </div>
      <div class="draft-field">
        <dt>Subject</dt>
        <dd>{{ fields.subject || "—" }}</dd>
      </div>
      <div v-if="fields.attachments" class="draft-field">
        <dt>Attachments</dt>
        <dd class="mono">{{ fields.attachments }}</dd>
      </div>
      <div class="draft-field">
        <dt>Body</dt>
        <dd class="body">{{ fields.body || "—" }}</dd>
      </div>
    </dl>

    <div v-else class="fields">
      <label class="field">
        <span class="label">From</span>
        <input v-model="fields.from" type="text" inputmode="email" autocomplete="off" spellcheck="false" />
      </label>
      <label class="field">
        <span class="label">To</span>
        <input
          v-model="fields.to"
          type="text"
          inputmode="email"
          autocomplete="off"
          spellcheck="false"
          placeholder="name@example.com, another@example.com"
        />
      </label>
      <div class="field-row">
        <label class="field">
          <span class="label">Cc</span>
          <input v-model="fields.cc" type="text" inputmode="email" autocomplete="off" spellcheck="false" />
        </label>
        <label class="field">
          <span class="label">Bcc</span>
          <input v-model="fields.bcc" type="text" inputmode="email" autocomplete="off" spellcheck="false" />
        </label>
      </div>
      <label class="field">
        <span class="label">Subject</span>
        <input v-model="fields.subject" type="text" autocomplete="off" />
      </label>
      <label class="field">
        <span class="label">Body</span>
        <textarea v-model="fields.body" rows="8" spellcheck="true"></textarea>
      </label>
      <label class="field">
        <span class="label">Attachments</span>
        <textarea
          v-model="fields.attachments"
          rows="2"
          spellcheck="false"
          placeholder="Absolute file paths, one per line (optional)"
        ></textarea>
        <span class="hint">Optional. One file path per line; files are read from this machine when sent.</span>
      </label>
    </div>

    <div v-if="error" class="error" role="alert">
      <CircleAlert :size="14" />
      <span>{{ error }}</span>
    </div>

    <div class="actions">
      <button class="primary" type="button" :disabled="submitting !== null" @click="send('approve')">
        <Spinner v-if="submitting === 'approve'" :size="13" />
        <Send v-else :size="14" />
        <span>Approve &amp; Send</span>
        <span class="btn-keys">
          <ShortcutBadge always placement="inline" modifier="ctrl" key-label="Enter" />
        </span>
      </button>
      <button class="reject" type="button" :disabled="submitting !== null" @click="send('reject')">
        <Spinner v-if="submitting === 'reject'" :size="13" />
        <X v-else :size="14" />
        <span>Reject</span>
        <span class="btn-keys">
          <ShortcutBadge always placement="inline" modifier="ctrl" key-label="N" />
        </span>
      </button>
    </div>
  </section>
</template>

<style scoped>
.email-card {
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  padding: 12px 14px;
}
.card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
  margin-bottom: 6px;
}
.icon-accent {
  color: var(--accent);
}
.head-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.edit-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
}
.edit-toggle:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}
.edit-toggle:disabled {
  opacity: 0.6;
  cursor: default;
}
.pending-badge {
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}
.intro {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--text-muted);
}
.intro strong {
  color: var(--text);
  font-weight: 500;
}
.draft-fields {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.draft-field {
  display: grid;
  grid-template-columns: 76px 1fr;
  gap: 8px;
  font-size: 12.5px;
  align-items: baseline;
}
.draft-field dt {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 600;
}
.draft-field dd {
  margin: 0;
  color: var(--text);
  overflow-wrap: anywhere;
  min-width: 0;
}
.draft-field dd.mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
  white-space: pre-wrap;
}
.draft-field dd.body {
  white-space: pre-wrap;
  max-height: 280px;
  overflow: auto;
}
.fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.field-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
@media (max-width: 560px) {
  .field-row {
    grid-template-columns: 1fr;
  }
}
.field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}
input,
textarea {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  padding: 6px 8px;
  outline: none;
}
input:focus,
textarea:focus {
  border-color: var(--accent);
}
textarea {
  resize: vertical;
  min-height: 42px;
  line-height: 1.45;
  font-family: var(--font-sans);
}
.field:last-child textarea {
  font-family: var(--font-mono);
  font-size: 12px;
}
.hint {
  font-size: 11px;
  color: var(--text-faint);
}
.error {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 9px;
  padding: 7px 9px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  color: var(--danger);
  border-radius: var(--radius-sm);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.error svg {
  flex: none;
  margin-top: 2px;
}
.actions {
  display: flex;
  gap: 7px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.actions button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: var(--radius-sm);
  padding: 6px 12px;
  font-size: 13px;
}
.actions button:hover:not(:disabled) {
  background: var(--bg-hover);
}
.actions button:disabled {
  opacity: 0.6;
  cursor: default;
}
.actions button.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}
.actions button.primary:hover:not(:disabled) {
  background: var(--accent-hover);
}
.actions button.reject {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 45%, transparent);
}
.btn-keys {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
</style>
