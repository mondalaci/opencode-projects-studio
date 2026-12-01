<script setup lang="ts">
import { computed } from "vue"
import type { AssistantReasoningBlock } from "@/api/types"
import { linkify } from "@/utils/linkify"

const props = defineProps<{ block: AssistantReasoningBlock }>()

/**
 * The reasoning as it is read.
 *
 * A streamed block leads and trails with blank lines — the paragraph breaks the
 * model writes — and in a pre-wrapped block those are line boxes like any other:
 * they hold the block open past the last word, with the accent bar hanging over
 * the gap beside them. The block should end with the reasoning, so the whitespace
 * at its two ends goes.
 */
const text = computed(() => props.block.text.trim())

/**
 * The reasoning as HTML, for the URLs in it: the block is plain text, so a link
 * the model leaves here would otherwise be unclickable like any other prose the
 * markdown renderer does not reach. `linkify` escapes the rest.
 */
const html = computed(() => linkify(text.value))
</script>

<template>
  <div class="reasoning" v-html="html"></div>
</template>

<style scoped>
/* The reasoning is part of the conversation, not a box set into it: it flows with
   the message column like the reply's own text, and a long one is as long as it
   is. It used to be a fixed-height window that scrolled itself along behind the
   newest token, which read as a separate pane rather than as prose — and it kept
   the reader from ever scrolling the reasoning as a whole. */
.reasoning {
  margin: 6px 0;
  border-left: 2px solid var(--border);
  /* The space above the text is padding, not the text's own margin: a child's top
     margin collapses out of this box, which left the accent bar starting below the
     block's top edge and pushed the whole block out of line with the avatar. */
  padding: 6px 0 0 10px;
  color: var(--text-muted);
  font-size: 13px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
