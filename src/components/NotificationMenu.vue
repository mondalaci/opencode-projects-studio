<script setup lang="ts">
import { Bell, BellOff, Volume2 } from "lucide-vue-next"
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "reka-ui"

/**
 * Notifications: mute, and a way to check the chime.
 *
 * These sit in the window's own top bar rather than in the tray menu, which is
 * only a window Show/Hide and Quit surface. The bell states the current setting
 * at a glance, and the menu carries the two actions that need one.
 */
defineProps<{ muted: boolean }>()
defineEmits<{ toggle: []; test: [] }>()
</script>

<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger as-child>
      <button
        class="notify-btn"
        :class="{ off: muted }"
        :title="muted ? 'Notifications muted' : 'Notifications on'"
        :aria-label="muted ? 'Notifications muted' : 'Notifications on'"
      >
        <BellOff v-if="muted" :size="16" />
        <Bell v-else :size="16" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent class="opencode-menu" :side-offset="4" align="end">
        <DropdownMenuItem class="opencode-menu-item" @select="$emit('toggle')">
          <BellOff v-if="muted" :size="14" />
          <Bell v-else :size="14" />
          {{ muted ? "Unmute notifications" : "Mute notifications" }}
        </DropdownMenuItem>
        <DropdownMenuSeparator class="opencode-menu-sep" />
        <DropdownMenuItem class="opencode-menu-item" @select="$emit('test')">
          <Volume2 :size="14" /> Test sound
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<style scoped>
/* The same quiet button as the top bar's other actions, because that is where it
   sits; the mute state is a mode, so it keeps the accent while it is on. */
.notify-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 5px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
}
.notify-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.notify-btn.off {
  color: var(--accent);
}
</style>
