<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue"
import { Check, HelpCircle, ShieldAlert } from "lucide-vue-next"
import ShortcutBadge from "./ShortcutBadge.vue"
import EmailApprovalCard from "./EmailApprovalCard.vue"
import type { FormDetail, FormField, FormOption, PermissionReply, PermissionRequest } from "@/api/types"
import { useApp } from "@/stores/app"
import { answerKeys } from "@/stores/shortcuts"
import { isEmailApprovalForm } from "@/utils/emailApproval"
import {
  answersSettle,
  fieldDefault,
  needsSubmit,
  noOptionIndex,
  normalizeValue,
  visibleFields,
  yesOptionIndex,
} from "@/utils/form"

const app = useApp()
const { pendingPermissions, pendingForms } = app.chat
const { replyPermission, replyForm } = app

/** Form answers, keyed `${formID}:${fieldKey}` then normalised on submit. */
const answers = reactive<Record<string, unknown>>({})
/** The question the keyboard shortcuts address in the active form. */
const activeQuestion = ref<{ formID: string; key: string } | null>(null)

/** Forms whose answer is already on its way, so a click that lands twice sends one. */
const sending = new Set<string>()
/** Permission requests already being replied to, for the same reason. */
const permissionSending = new Set<string>()

/**
 * The generic question forms. Email approvals have their own editable card
 * and buttons, so the question keyboard shortcuts never act on them (a
 * stray Ctrl+Y must not send an email).
 */
const questionForms = computed(() => pendingForms.value.filter((form) => !isEmailApprovalForm(form)))

/** The topmost pending question form, which owns the number and Yes/No shortcuts. */
const activeForm = computed<FormDetail | null>(() => questionForms.value[0] ?? null)

/** The question Ctrl+Y / Ctrl+N and Alt+digit currently act on. */
const activeField = computed<FormField | null>(() => {
  const form = activeForm.value
  if (!form) return null
  const fields = visibleFields(form)
  const chosen = activeQuestion.value
  if (chosen?.formID === form.id) {
    const match = fields.find((field) => field.key === chosen.key)
    if (match) return match
  }
  return fields.find((field) => choices(field).length > 0) ?? fields[0] ?? null
})

function fieldValue(form: FormDetail, field: FormField): unknown {
  const key = `${form.id}:${field.key}`
  if (key in answers) return answers[key]
  // An untouched Yes/No holds no answer: "no" is a choice, not a starting point.
  if (field.type === "boolean") return undefined
  return fieldDefault(field)
}

function setField(form: FormDetail, field: FormField, value: unknown) {
  answers[`${form.id}:${field.key}`] = value
}

/** The buttons a field puts on the card: its own options, or a Yes/No pair. */
function choices(field: FormField): FormOption[] {
  if (field.options?.length) return field.options
  if (field.type === "boolean") return [{ value: "true", label: "Yes" }, { value: "false", label: "No" }]
  return []
}

/**
 * Whether a field is a yes/no question: a boolean, or any single choice
 * between two options ("Proceed to payment" / "Cancel"). Those get the
 * Ctrl+Y / Ctrl+N badges and no option numbers; a longer list, or a
 * multiselect, is answered by number.
 */
function isBinary(field: FormField): boolean {
  if (field.type === "multiselect" || field.type === "external") return false
  return field.type === "boolean" || choices(field).length === 2
}

/** Whether a field has a chosen answer already, for advancing the active question. */
function answered(form: FormDetail, field: FormField): boolean {
  const value = fieldValue(form, field)
  if (field.type === "boolean") return typeof value === "boolean"
  if (field.type === "multiselect") return Array.isArray(value) && value.length > 0
  return value !== undefined && value !== null && String(value) !== ""
}

/** Move the keyboard highlight to the next unanswered choice after `from`. */
function advanceActive(form: FormDetail, from: FormField) {
  const fields = visibleFields(form)
  const start = fields.findIndex((field) => field.key === from.key)
  const ordered = start >= 0 ? [...fields.slice(start + 1), ...fields.slice(0, start)] : fields
  const next = ordered.find((field) => choices(field).length > 0 && !answered(form, field))
  if (next) activeQuestion.value = { formID: form.id, key: next.key }
}

/** An option click: a toggle when several may be picked, a choice when one may. */
function choose(form: FormDetail, field: FormField, value: string) {
  const key = `${form.id}:${field.key}`
  const multi = field.type === "multiselect"
  if (multi) {
    const current = Array.isArray(answers[key]) ? (answers[key] as string[]) : []
    const pos = current.indexOf(value)
    answers[key] = pos === -1 ? [...current, value] : current.filter((item) => item !== value)
  } else {
    setField(form, field, field.type === "boolean" ? value === "true" : value)
  }
  activeQuestion.value = { formID: form.id, key: field.key }
  // The click that lands the last choice is the form's send, not just a pick.
  if (submitIfSettled(form)) return
  if (!multi) advanceActive(form, field)
}

function isPicked(form: FormDetail, field: FormField, value: string): boolean {
  const current = fieldValue(form, field)
  if (field.type === "multiselect") return Array.isArray(current) && (current as string[]).includes(value)
  return current !== undefined && current !== null && String(current) === value
}

function isActiveField(form: FormDetail, field: FormField): boolean {
  return activeForm.value?.id === form.id && activeField.value?.key === field.key
}

/** Answer a form the moment its last choice lands: the card keeps no Submit button. */
function submitIfSettled(form: FormDetail): boolean {
  if (!answersSettle(form, (field) => fieldValue(form, field))) return false
  submit(form)
  return true
}

function submit(form: FormDetail) {
  if (sending.has(form.id)) return
  const answer: Record<string, unknown> = {}
  for (const field of visibleFields(form)) {
    answer[field.key] = normalizeValue(field, fieldValue(form, field))
  }
  sending.add(form.id)
  // A reply that fails leaves the form pending, so it may be answered again.
  void replyForm(form.sessionID, form.id, answer).catch(() => sending.delete(form.id))
}

async function answerPermission(request: PermissionRequest, reply: PermissionReply) {
  if (permissionSending.has(request.id)) return
  permissionSending.add(request.id)
  try {
    await replyPermission(request.sessionID, request.id, reply)
  } catch {
    /* Leave the card pending so it can be answered again. */
  } finally {
    permissionSending.delete(request.id)
  }
}

/* ------------------------------ keyboard layer ----------------------------- */

/**
 * The dock is usually not focused — the composer is — so the answer shortcuts
 * listen on the window, in the capture phase, and only claim a key when there
 * is a pending action it can perform. Modal dialogs keep their own keys, and
 * their own Ctrl+Y / Ctrl+N in ConfirmDialog.
 */
function digitOf(event: KeyboardEvent): number | null {
  const match = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)
  return match ? Number(match[1]) : null
}

function modalOpen(): boolean {
  return document.querySelector('[role="alertdialog"], [role="dialog"][aria-modal="true"]') !== null
}

function chooseOption(form: FormDetail, field: FormField, index: number | null): boolean {
  if (index === null) return false
  const option = choices(field)[index]
  if (!option) return false
  choose(form, field, option.value)
  return true
}

function pickAnswer(form: FormDetail, field: FormField, kind: "yes" | "no"): boolean {
  // Yes/No belongs to yes/no questions only (boolean or a two-option single
  // choice); a longer list is answered by its number badge (Alt+1…9).
  if (!isBinary(field)) return false
  const options = choices(field)
  if (options.length === 0) return false
  const index = kind === "yes" ? yesOptionIndex(options) : noOptionIndex(options)
  return chooseOption(form, field, index)
}

function handlePermissionKey(event: KeyboardEvent, ctrl: boolean, alt: boolean, digit: number | null): boolean {
  const request = pendingPermissions.value[0]
  if (!request) return false
  if (ctrl) {
    if (event.code === answerKeys.yes) {
      void answerPermission(request, "once")
      return true
    }
    if (event.code === answerKeys.no) {
      void answerPermission(request, "reject")
      return true
    }
    return false
  }
  if (alt && digit !== null) {
    const reply: PermissionReply | undefined = (["once", "always", "reject"] as const)[digit - 1]
    if (!reply) return false
    void answerPermission(request, reply)
    return true
  }
  return false
}

function handleFormKey(event: KeyboardEvent, ctrl: boolean, alt: boolean, digit: number | null): boolean {
  const form = activeForm.value
  if (!form) return false
  const fields = visibleFields(form)
  const field = activeField.value
  if (!field) return false

  if (ctrl) {
    if (digit !== null) {
      // A single-question form has nothing to select, so Ctrl+N aliases Alt+N
      // and picks option N directly; a multi-question form uses Ctrl+N to pick
      // which question the digits act on.
      if (fields.length === 1) return isBinary(field) ? false : chooseOption(form, field, digit - 1)
      const target = fields[digit - 1]
      if (!target) return false
      activeQuestion.value = { formID: form.id, key: target.key }
      return true
    }
    if (event.code === answerKeys.yes) return pickAnswer(form, field, "yes")
    if (event.code === answerKeys.no) return pickAnswer(form, field, "no")
    if (event.code === "Enter") {
      if (!needsSubmit(form)) return false
      submit(form)
      return true
    }
    return false
  }
  if (alt && digit !== null) return isBinary(field) ? false : chooseOption(form, field, digit - 1)
  return false
}

function onKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.repeat) return
  if (!pendingPermissions.value.length && !questionForms.value.length) return
  const ctrl = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
  const alt = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
  if (!ctrl && !alt) return
  if (modalOpen()) return
  const digit = digitOf(event)
  const handled = pendingPermissions.value.length
    ? handlePermissionKey(event, ctrl, alt, digit)
    : handleFormKey(event, ctrl, alt, digit)
  if (!handled) return
  event.preventDefault()
  event.stopPropagation()
}

onMounted(() => window.addEventListener("keydown", onKeyDown, true))
onBeforeUnmount(() => window.removeEventListener("keydown", onKeyDown, true))
</script>

<template>
  <div v-if="pendingPermissions.length || pendingForms.length" class="dock">
    <div v-for="request in pendingPermissions" :key="request.id" class="card permission">
      <div class="card-head">
        <ShieldAlert :size="16" class="icon-warn" />
        <span>Permission required</span>
        <span class="perm-name">{{ request.action }}</span>
      </div>
      <div v-if="request.resources?.length" class="patterns">
        <code v-for="resource in request.resources" :key="resource">{{ resource }}</code>
      </div>
      <div class="actions">
        <button class="primary" @click="answerPermission(request, 'once')">
          <span>Allow once</span>
          <span class="btn-keys">
            <ShortcutBadge always placement="inline" modifier="alt" key-label="1" />
            <ShortcutBadge always placement="inline" modifier="ctrl" key-label="Y" />
          </span>
        </button>
        <button @click="answerPermission(request, 'always')">
          <span>Always allow</span>
          <span class="btn-keys">
            <ShortcutBadge always placement="inline" modifier="alt" key-label="2" />
          </span>
        </button>
        <button class="danger" @click="answerPermission(request, 'reject')">
          <span>Deny</span>
          <span class="btn-keys">
            <ShortcutBadge always placement="inline" modifier="alt" key-label="3" />
            <ShortcutBadge always placement="inline" modifier="ctrl" key-label="N" />
          </span>
        </button>
      </div>
    </div>

    <template v-for="form in pendingForms" :key="form.id">
      <EmailApprovalCard v-if="isEmailApprovalForm(form)" :form="form" />
      <div v-else class="card question">
        <div class="card-head">
          <HelpCircle :size="16" class="icon-accent" />
          <span>{{ form.title || "Question" }}</span>
        </div>
        <div
          v-for="(field, fieldIndex) in visibleFields(form)"
          :key="field.key"
          class="question-block"
          :class="{ active: visibleFields(form).length > 1 && isActiveField(form, field) }"
        >
          <div class="question-heading">
            <p class="question-text">{{ field.title || field.key }}</p>
            <span v-if="visibleFields(form).length > 1" class="question-keys">
              <ShortcutBadge always placement="inline" modifier="ctrl" :key-label="String(fieldIndex + 1)" />
            </span>
          </div>
          <p v-if="field.description" class="question-desc">{{ field.description }}</p>

          <!-- The card carries what is *chosen*; anything free-form is answered by
               typing in the composer, so no question grows a second input area. -->
          <div v-if="choices(field).length" class="options" :class="{ row: field.type === 'boolean' }">
            <button
              v-for="(option, optionIndex) in choices(field)"
              :key="option.value"
              class="option"
              :class="{ picked: isPicked(form, field, option.value) }"
              @click="choose(form, field, option.value)"
            >
              <span class="option-mark"><Check v-if="isPicked(form, field, option.value)" :size="14" /></span>
              <span class="option-body">
                <span class="option-label">{{ option.label }}</span>
                <span v-if="option.description" class="option-desc">{{ option.description }}</span>
              </span>
              <span class="option-keys">
                <ShortcutBadge
                  v-if="!isBinary(field)"
                  always
                  placement="inline"
                  modifier="alt"
                  :key-label="String(optionIndex + 1)"
                />
                <ShortcutBadge
                  v-if="isBinary(field) && yesOptionIndex(choices(field)) === optionIndex"
                  always
                  placement="inline"
                  modifier="ctrl"
                  key-label="Y"
                />
                <ShortcutBadge
                  v-if="isBinary(field) && noOptionIndex(choices(field)) === optionIndex"
                  always
                  placement="inline"
                  modifier="ctrl"
                  key-label="N"
                />
              </span>
            </button>
          </div>
        </div>

        <!-- A form that keeps its button: nothing on the card ends a multiple
             choice or a browser step, so those are sent by hand. -->
        <div v-if="needsSubmit(form)" class="actions">
          <button class="primary" @click="submit(form)">
            <span>Submit</span>
            <span class="btn-keys">
              <ShortcutBadge always placement="inline" modifier="ctrl" key-label="Enter" />
            </span>
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.dock {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: var(--content-width);
  /* Inset like the composer, so a question reads as part of the conversation
     rather than as a second input area: one gutter each side, the width the
     message content itself occupies. */
  padding: 0 40px;
  margin: 6px auto 0;
  width: 100%;
}
@media (max-width: 900px) {
  .dock {
    padding: 0;
  }
}
.card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  padding: 12px 14px;
}
.permission {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}
.card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
  margin-bottom: 8px;
}
.icon-warn,
.icon-accent {
  color: var(--accent);
}
.perm-name {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-muted);
  font-weight: 400;
}
.patterns {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 10px;
}
.patterns code {
  font-family: var(--font-mono);
  font-size: 12px;
  background: var(--code-bg);
  border: 1px solid var(--code-border);
  padding: 4px 7px;
  border-radius: var(--radius-sm);
  color: #d6deeb;
  overflow-wrap: anywhere;
}
.actions {
  display: flex;
  gap: 7px;
  flex-wrap: wrap;
}
.actions button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--border);
  background: var(--bg);
  border-radius: var(--radius-sm);
  padding: 6px 12px;
  font-size: 13px;
}
.actions button:hover {
  background: var(--bg-hover);
}
.actions button.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}
.actions button.primary:hover {
  background: var(--accent-hover);
}
.actions button.danger {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 45%, transparent);
}
.question-block {
  margin-bottom: 12px;
  border-radius: var(--radius-sm);
}
.question-block.active {
  outline: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
  outline-offset: 2px;
}
.question-heading {
  display: flex;
  align-items: center;
  gap: 6px;
}
.question-text {
  margin: 0 0 4px;
  font-size: 13.5px;
}
.question-desc {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--text-muted);
}
.btn-keys,
.question-keys {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.question-keys {
  margin-bottom: 4px;
}
.options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.options.row {
  flex-direction: row;
}
.option {
  display: flex;
  flex-direction: row;
  align-items: flex-start;
  gap: 9px;
  text-align: left;
  border: 1px solid var(--border);
  background: var(--bg);
  border-radius: var(--radius-sm);
  padding: 7px 11px;
  font-size: 13px;
}
.option:hover {
  background: var(--bg-hover);
}
.option.picked {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
}
.option-mark {
  display: flex;
  width: 14px;
  flex: none;
  justify-content: center;
  margin-top: 2px;
  color: var(--accent);
}
.option-body {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}
.option-keys {
  display: inline-flex;
  align-items: center;
  align-self: center;
  gap: 4px;
  flex: none;
  margin-left: auto;
}
.option-label {
  font-weight: 500;
}
.option-desc {
  font-size: 11.5px;
  color: var(--text-muted);
}
</style>
