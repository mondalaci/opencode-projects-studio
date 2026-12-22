<script setup lang="ts">
import { computed } from "vue"
import { ArrowLeft } from "lucide-vue-next"
import { splitPath } from "@/utils/diff"
import AppTooltip from "./AppTooltip.vue"
import WindowControls from "./WindowControls.vue"

/**
 * Header for whatever the centre pane is showing (a diff, or a file).
 *
 * While the source-control panel is shown, its header is the right-hand end of
 * the window and owns the window buttons. On a narrow window the panel collapses
 * and the buttons move here. Callers add their own badges and actions through
 * the two slots.
 */
const props = defineProps<{ path: string; closeTitle?: string }>()
const emit = defineEmits<{ (event: "close"): void }>()

const base = computed(() => splitPath(props.path).base)
const dir = computed(() => splitPath(props.path).dir)
</script>

<template>
  <header class="editor-head drag-region">
    <AppTooltip :label="closeTitle ?? 'Back to chat'" keys="Esc">
      <button class="editor-icon" aria-label="Back to chat" @click="emit('close')">
        <ArrowLeft :size="16" />
      </button>
    </AppTooltip>
    <div class="paths">
      <span class="path-base">{{ base }}</span>
      <span v-if="dir" class="path-dir">{{ dir }}</span>
      <slot name="path-extra" />
    </div>
    <slot name="actions" />
    <div class="fallback-controls">
      <WindowControls />
    </div>
  </header>
</template>

<style scoped>
.editor-head {
  flex: none;
  height: var(--header-height);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elevated);
}
.paths {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 7px;
  font-size: 13px;
}
.path-base {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.path-dir {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fallback-controls {
  display: none;
  flex: none;
}
@media (max-width: 1200px) {
  .fallback-controls {
    display: flex;
  }
}
</style>
