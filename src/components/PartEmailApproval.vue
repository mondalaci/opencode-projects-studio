<script setup lang="ts">
import { computed } from "vue"
import { CircleAlert, CircleSlash, Check, Mail, Send } from "lucide-vue-next"
import type { AssistantToolBlock } from "@/api/types"
import { emailApprovalHistory, type EmailApprovalStatus } from "@/utils/emailApproval"
import { formatDateTime } from "@/utils/format"

/**
 * The conversation's durable record of an email approval.
 *
 * While the form is pending this is the read-only summary above the editable
 * dock card; once settled it is the sent/rejected record that remains in the
 * thread — including after a reload, because the tool block's metadata is part
 * of the persisted message.
 */
const props = defineProps<{ block: AssistantToolBlock }>()

const history = computed(() => emailApprovalHistory(props.block))

const statusLabel: Record<EmailApprovalStatus, string> = {
  pending: "Pending",
  sent: "Sent",
  rejected: "Rejected",
  failed: "Failed",
  cancelled: "Cancelled",
}

const note = computed(() => {
  const current = history.value
  if (!current) return ""
  if (current.status === "pending") {
    return current.fields.to || current.fields.subject
      ? "Waiting for your review in the approval card below."
      : "Preparing the email draft for your review."
  }
  if (current.status === "sent") return "Sent through Gmail."
  if (current.status === "rejected") {
    return current.reason === "cancelled"
      ? "Withdrawn before sending; the email was not sent."
      : "Rejected; the email was not sent."
  }
  if (current.status === "cancelled") return "Cancelled; the email was not sent."
  return current.error ? `Not sent: ${current.error}` : "The email was not sent."
})

const when = computed(() => {
  const current = history.value
  if (!current) return ""
  const stamp = current.sentAt ?? current.decidedAt ?? current.requestedAt
  return stamp ? formatDateTime(stamp) : ""
})

const hasDetails = computed(() => {
  const current = history.value
  if (!current) return false
  return Boolean(
    current.fields.to ||
      current.fields.cc ||
      current.fields.bcc ||
      current.fields.subject ||
      current.fields.body ||
      current.fields.attachments,
  )
})

const statusIcon = computed(() => {
  switch (history.value?.status) {
    case "sent":
      return Check
    case "rejected":
    case "cancelled":
      return CircleSlash
    case "failed":
      return CircleAlert
    default:
      return Send
  }
})
</script>

<template>
  <div v-if="history" class="email-history" :class="`status-${history.status}`">
    <div class="card-head">
      <Mail :size="16" class="icon-accent" />
      <span>Email approval</span>
      <span class="status-badge">
        <component :is="statusIcon" :size="12" />
        {{ statusLabel[history.status] }}
      </span>
    </div>

    <p class="status-note">{{ note }}</p>

    <dl v-if="hasDetails" class="fields">
      <div v-if="history.fields.from" class="field">
        <dt>From</dt>
        <dd>{{ history.fields.from }}</dd>
      </div>
      <div v-if="history.fields.to" class="field">
        <dt>To</dt>
        <dd>{{ history.fields.to }}</dd>
      </div>
      <div v-if="history.fields.cc" class="field">
        <dt>Cc</dt>
        <dd>{{ history.fields.cc }}</dd>
      </div>
      <div v-if="history.fields.bcc" class="field">
        <dt>Bcc</dt>
        <dd>{{ history.fields.bcc }}</dd>
      </div>
      <div v-if="history.fields.subject" class="field">
        <dt>Subject</dt>
        <dd>{{ history.fields.subject }}</dd>
      </div>
      <div v-if="history.fields.attachments" class="field">
        <dt>Attachments</dt>
        <dd class="mono">{{ history.fields.attachments }}</dd>
      </div>
      <div v-if="history.fields.body" class="field">
        <dt>Body</dt>
        <dd class="body">{{ history.fields.body }}</dd>
      </div>
    </dl>

    <div v-if="when || history.messageID" class="footer">
      <span v-if="when">{{ when }}</span>
      <span v-if="history.messageID" class="mono">Message ID: {{ history.messageID }}</span>
    </div>
  </div>
</template>

<style scoped>
.email-history {
  margin: 8px 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
  padding: 12px 14px;
}
.email-history.status-rejected,
.email-history.status-cancelled {
  border-color: color-mix(in srgb, var(--text-muted) 35%, transparent);
}
.email-history.status-failed {
  border-color: color-mix(in srgb, var(--danger) 45%, transparent);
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
.status-badge {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  color: var(--text-muted);
}
.status-sent .status-badge {
  color: #4ade80;
  border-color: color-mix(in srgb, #4ade80 45%, transparent);
}
.status-pending .status-badge {
  color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}
.status-rejected .status-badge,
.status-cancelled .status-badge {
  color: var(--text-muted);
}
.status-failed .status-badge {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 45%, transparent);
}
.status-note {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--text-muted);
}
.fields {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.field {
  display: grid;
  grid-template-columns: 76px 1fr;
  gap: 8px;
  font-size: 12.5px;
  align-items: baseline;
}
.field dt {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 600;
}
.field dd {
  margin: 0;
  color: var(--text);
  overflow-wrap: anywhere;
  min-width: 0;
}
.field dd.mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
  white-space: pre-wrap;
}
.field dd.body {
  white-space: pre-wrap;
  max-height: 260px;
  overflow: auto;
}
.footer {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 9px;
  padding-top: 7px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-faint);
}
.footer .mono {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
</style>
