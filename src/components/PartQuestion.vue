<script setup lang="ts">
import { computed } from "vue"
import { Check, CircleSlash, HelpCircle } from "lucide-vue-next"
import type { AssistantToolBlock } from "@/api/types"
import { questionHistory } from "@/utils/question"

/**
 * A question the model asked, as the conversation keeps it.
 *
 * The live card is the dock's, drawn while the form is pending. Once it is
 * answered or withdrawn the dock drops it, and this draws the same ask from the
 * finished tool call: the questions, the options it offered, and the ones that
 * were picked. A typed reply is not repeated here — it is already a message of
 * the reader's own — but it is what tells an answered question from a dismissed
 * one.
 */
const props = defineProps<{ block: AssistantToolBlock }>()

const history = computed(() => questionHistory(props.block))

/** The heading: the server's own summary, or a plain name for the ask. */
const heading = computed(() => {
  const current = history.value
  if (!current) return "Question"
  return current.title || (current.questions.length === 1 ? "Question" : "Questions")
})
</script>

<template>
  <div v-if="history" class="question-card">
    <div class="card-head">
      <HelpCircle :size="16" class="icon-accent" />
      <span>{{ heading }}</span>
    </div>

    <div v-for="(question, index) in history.questions" :key="index" class="question-block">
      <p class="question-text">{{ question.prompt }}</p>
      <p v-if="question.header" class="question-desc">{{ question.header }}</p>

      <div v-if="question.options.length" class="options">
        <div
          v-for="(option, optionIndex) in question.options"
          :key="optionIndex"
          class="option"
          :class="{ picked: option.picked }"
        >
          <span class="option-mark"><Check v-if="option.picked" :size="14" /></span>
          <span class="option-body">
            <span class="option-label">{{ option.label }}</span>
            <span v-if="option.description" class="option-desc">{{ option.description }}</span>
          </span>
        </div>
      </div>
    </div>

    <!-- A question nobody answered says so, rather than looking like a card that
         is still waiting: the call is over, and nothing on it can be clicked. -->
    <div v-if="history.outcome === 'dismissed' || history.outcome === 'failed'" class="question-status">
      <CircleSlash :size="13" />
      <span>
        {{ history.outcome === "failed" ? history.error : "Dismissed without an answer." }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.question-card {
  margin: 8px 0;
  border: 1px solid var(--border);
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
  margin-bottom: 8px;
}
.icon-accent {
  color: var(--accent);
}
.question-block {
  margin-bottom: 12px;
}
.question-block:last-child {
  margin-bottom: 0;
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
.options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.option {
  display: flex;
  flex-direction: row;
  align-items: flex-start;
  gap: 9px;
  border: 1px solid var(--border);
  background: var(--bg);
  border-radius: var(--radius-sm);
  padding: 7px 11px;
  font-size: 13px;
}
/* A picked option is the record of the answer: the same accent the live card
   used, so the finished one reads as the same widget. */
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
  flex-direction: column;
  gap: 1px;
}
.option-label {
  font-weight: 500;
}
.option-desc {
  font-size: 11.5px;
  color: var(--text-muted);
}
.question-status {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  font-size: 12px;
  color: var(--text-faint);
}
</style>
