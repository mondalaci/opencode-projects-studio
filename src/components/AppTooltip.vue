<script setup lang="ts">
import { computed } from "vue"
import { TooltipContent, TooltipPortal, TooltipRoot, TooltipTrigger } from "reka-ui"

/**
 * The app's tooltip: a label with the shortcut that fires the control, rendered
 * as key chips rather than as "(Alt+X)" in prose.
 *
 * The browser's own `title` tooltip is unstyled, appears only after a fistful of
 * seconds and cannot hold a styled key, so any control with a shortcut wants this
 * one instead. Everything else — plain descriptions of a badge, a truncated path
 * — still reads fine as a `title`; this is for the controls a reader operates.
 *
 * Reka's `TooltipTrigger` takes the wrapped control through `as-child`, so the
 * slotted element stays the real button: its classes, click handler and key badge
 * all sit where they were, and the trigger only adds the hover/focus wiring.
 */
const props = defineProps<{
  /** What the control does, in a few words. */
  label: string
  /**
   * The shortcut, as written on the keyboard: `Alt+D`, `Shift+Enter`, `Esc`.
   * Split on `+` and whitespace, one chip per token.
   */
  keys?: string
  /** A second, quieter line — what a control cannot do, and why. */
  hint?: string
  side?: "top" | "right" | "bottom" | "left"
  align?: "start" | "center" | "end"
  /** Keep the tooltip out of the way while a control does nothing. */
  disabled?: boolean
}>()

const tokens = computed(() => (props.keys ?? "").split(/[+\s]+/).filter(Boolean))
</script>

<template>
  <TooltipRoot :disabled="props.disabled">
    <TooltipTrigger as-child>
      <slot />
    </TooltipTrigger>
    <TooltipPortal>
      <TooltipContent
        class="studio-tooltip"
        :side="props.side ?? 'bottom'"
        :align="props.align ?? 'center'"
        :side-offset="6"
        :collision-padding="8"
      >
        <span class="studio-tooltip-row">
          <span class="studio-tooltip-label">{{ props.label }}</span>
          <span v-if="tokens.length" class="studio-tooltip-keys">
            <kbd v-for="token in tokens" :key="token">{{ token }}</kbd>
          </span>
        </span>
        <span v-if="props.hint" class="studio-tooltip-hint">{{ props.hint }}</span>
      </TooltipContent>
    </TooltipPortal>
  </TooltipRoot>
</template>
