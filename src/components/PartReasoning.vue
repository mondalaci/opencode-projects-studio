<script setup lang="ts">
import { computed } from "vue"
import type { AssistantReasoningBlock } from "@/api/types"
import Markdown from "./Markdown.vue"

const props = defineProps<{ block: AssistantReasoningBlock; streaming?: boolean }>()

/**
 * The reasoning as it is read.
 *
 * A streamed block leads and trails with blank lines — the paragraph breaks the
 * model writes — and the renderer's own block spacing is what holds the pieces
 * apart, so the whitespace at the two ends goes.
 */
const text = computed(() => props.block.text.trim())
</script>

<template>
  <!--
    The reasoning is rendered as markdown, like the reply it works toward: a
    model reasons in fences, backticks, lists and formulas, and drawing that as
    plain text showed the furniture — a fenced js block arrived as three literal
    backticks around unhighlighted code. The stream is what makes it matter most:
    thinking is the only thing on screen until the reply starts, so the half
    written side of it has to be readable while it is still arriving. `streaming`
    is handed on for the same reason it is handed to the reply: a fence that is
    still open is shown as code and not yet drawn as a diagram. Sound is the one
    thing not handed on — a block the model is only considering should not play.
  -->
  <div class="reasoning">
    <Markdown :text="text" :streaming="streaming" :autoplay="false" />
  </div>
</template>

<style scoped>
/* The reasoning is part of the conversation, not a box set into it: it flows with
   the message column like the reply's own text, and a long one is as long as it
   is. It used to be a fixed-height window that scrolled itself along behind the
   newest token, which read as a separate pane rather than as prose — and it kept
   the reader from ever scrolling the reasoning as a whole.

   The muted tone is inherited by the markdown inside it — the paragraphs, the
   list items, the table cells — while a code block keeps the palette it has
   everywhere else. Only the block-level spacing is tightened: thinking is read
   as it goes by, so a gap between two thoughts is not the reply's gap. */
.reasoning {
  margin: 6px 0;
  border-left: 2px solid var(--border);
  /* The space above the text is padding, not the text's own margin: a child's top
     margin collapses out of this box, which left the accent bar starting below the
     block's top edge and pushed the whole block out of line with the avatar. */
  padding: 6px 0 0 10px;
  color: var(--text-muted);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.reasoning :deep(.markdown p),
.reasoning :deep(.markdown ul),
.reasoning :deep(.markdown ol) {
  margin-bottom: 0.55em;
}
/* Code is read at the size of the code around it, not shrunk by the reasoning's
   smaller type: 0.85em of 13px is too small to follow a function. */
.reasoning :deep(.markdown code) {
  font-size: 12px;
}
</style>
