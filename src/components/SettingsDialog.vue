<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue"
import { X } from "lucide-vue-next"
import { desktopBridge } from "@/api/desktop"
import AppTooltip from "./AppTooltip.vue"
import {
  MODIFIER_KEYS,
  acceleratorFromKeyboardEvent,
  shortcutTokens,
} from "@/utils/accelerator"

/**
 * Settings: the application-wide preferences that are not attached to a
 * conversation. Today that is the global shortcut that hides and reveals the
 * studio window, recorded by pressing the chord itself and stored in the
 * runtime config through the desktop bridge.
 */
const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: [] }>()

const config = desktopBridge()?.config
const platform = desktopBridge()?.platform

const shortcut = ref("")
const recording = ref(false)
const saving = ref(false)
const error = ref<string | null>(null)
const recorderEl = ref<HTMLButtonElement | null>(null)

const tokens = computed(() => (shortcut.value ? shortcutTokens(shortcut.value, platform) : []))

async function load() {
  error.value = null
  shortcut.value = ""
  if (!config) return
  try {
    shortcut.value = await config.toggleWindowShortcut()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

async function save(next: string) {
  if (!config) return
  saving.value = true
  error.value = null
  try {
    const result = await config.setToggleWindowShortcut(next)
    if (!result.ok) {
      error.value = result.error ?? "Could not save the shortcut."
      return
    }
    shortcut.value = next
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    saving.value = false
  }
}

function startRecording() {
  if (!config || saving.value) return
  error.value = null
  recording.value = true
  void nextTick(() => recorderEl.value?.focus())
}

function clear() {
  recording.value = false
  void save("")
}

function onKeydown(event: KeyboardEvent) {
  if (!props.open) return
  if (recording.value) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (MODIFIER_KEYS.has(event.key)) return
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    if (event.key === "Escape" && plain) {
      recording.value = false
      return
    }
    const accelerator = acceleratorFromKeyboardEvent(event, platform)
    if (!accelerator) {
      error.value = "Hold Ctrl, Alt or Cmd with a key, or use a function key."
      return
    }
    recording.value = false
    void save(accelerator)
    return
  }
  if (event.key === "Escape") {
    event.preventDefault()
    event.stopImmediatePropagation()
    emit("close")
  }
}

watch(
  () => props.open,
  (open) => {
    if (!open) {
      window.removeEventListener("keydown", onKeydown, true)
      recording.value = false
      error.value = null
      return
    }
    window.addEventListener("keydown", onKeydown, true)
    void load()
  },
)

onBeforeUnmount(() => window.removeEventListener("keydown", onKeydown, true))
</script>

<template>
  <div v-if="open" class="settings-overlay" @click.self="emit('close')">
    <div class="settings-dialog" role="dialog" aria-modal="true" aria-label="Settings">
      <header class="head">
        <h2>Settings</h2>
        <AppTooltip label="Close" keys="Esc" align="end">
          <button type="button" class="icon" aria-label="Close" @click="emit('close')">
            <X :size="14" />
          </button>
        </AppTooltip>
      </header>

      <div class="body">
        <section class="setting">
          <div class="setting-copy">
            <div class="setting-label">Toggle window shortcut</div>
            <p class="setting-hint">
              A global shortcut that hides the studio when it is in front and brings it back from anywhere else.
            </p>
          </div>
          <div class="shortcut-row">
            <button
              ref="recorderEl"
              type="button"
              class="recorder"
              :class="{ recording, unset: !shortcut }"
              :disabled="!config || saving"
              @click="startRecording"
            >
              <template v-if="recording">Press shortcut…</template>
              <template v-else-if="tokens.length">
                <kbd v-for="token in tokens" :key="token">{{ token }}</kbd>
              </template>
              <template v-else>Not set</template>
            </button>
            <button v-if="shortcut" type="button" class="ghost" :disabled="!config || saving" @click="clear">
              Clear
            </button>
          </div>
        </section>

        <p v-if="recording" class="note">Press the keys for the new shortcut, or Esc to cancel.</p>
        <p v-else-if="!config" class="note">Only the desktop app can set a global shortcut.</p>
        <p v-else class="note">Click the field and press the keys to change it.</p>
        <p v-if="saving" class="note">Saving…</p>
        <p v-if="error" class="error">{{ error }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-overlay {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.5);
}
.settings-dialog {
  width: min(480px, 100%);
  display: flex;
  flex-direction: column;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  overflow: hidden;
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 10px 10px 14px;
  border-bottom: 1px solid var(--border);
}
.head h2 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}
.icon {
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  display: grid;
  place-items: center;
}
.icon:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.body {
  padding: 14px;
}
.setting {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.setting-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.setting-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.setting-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
}
.shortcut-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.recorder {
  flex: 1;
  min-width: 0;
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex-wrap: wrap;
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--text);
  font-size: 12.5px;
}
.recorder:hover:not(:disabled) {
  border-color: var(--border-strong);
}
.recorder.recording {
  border-color: var(--accent);
  color: var(--accent);
}
.recorder.unset {
  color: var(--text-faint);
}
.recorder:disabled {
  opacity: 0.5;
  cursor: default;
}
.recorder kbd {
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  border: 1px solid var(--border-strong);
  background: var(--bg-active);
  color: var(--text);
}
.ghost {
  flex: none;
  padding: 5px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-size: 12.5px;
}
.ghost:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}
.ghost:disabled {
  opacity: 0.5;
  cursor: default;
}
.note {
  margin: 10px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-faint);
}
.error {
  margin: 8px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--danger);
  word-break: break-word;
}
</style>
