<script setup lang="ts">
import { onMounted, ref } from "vue"
import { TooltipProvider } from "reka-ui"
import ChatShell from "./components/ChatShell.vue"
import InstancePicker from "./components/InstancePicker.vue"
import LinkPreview from "./components/LinkPreview.vue"
import Spinner from "./components/Spinner.vue"
import WindowResizeHandles from "./components/WindowResizeHandles.vue"
import { useApp } from "@/stores/app"
import { useFaviconProgress } from "@/stores/favicon"
import { useHandoffModels } from "@/stores/handoffModels"

const app = useApp()
useFaviconProgress()
// The launcher's `model:` list is this window's starred models; publishing them
// is part of the app running, not of any one screen.
useHandoffModels()
const connected = app.connection.connected

// Keep the picker hidden while we try to restore the last server, so it does
// not flash on load when a stored server is actually reachable.
const booting = ref(!connected.value)

onMounted(async () => {
  if (connected.value) {
    booting.value = false
    return
  }
  try {
    await app.connection.scan()

    // Reconnect to the most recently used server when it is reachable and we
    // either already hold credentials or it needs none.
    const saved = [...app.connection.saved.value].sort((a, b) => b.lastUsed - a.lastUsed)
    const last = saved[0]
    if (!last) return
    const info = app.connection.instances.value.find((item) => item.origin === last.origin)
    if (!info) return
    if (info.requiresAuth && !last.password) return
    await app.connect(info, app.connection.credentialsFor(last.origin))
  } finally {
    booting.value = false
  }
})
</script>

<template>
  <!-- The shared tooltip timing for every control in the app: long enough that a
       pointer crossing the chrome does not pop one open, short enough that
       resting on a control feels answered, and the skip delay lets a reader run
       along a row of buttons without waiting again each time. -->
  <TooltipProvider :delay-duration="450" :skip-delay-duration="120">
    <div v-if="booting" class="booting">
      <Spinner :size="22" />
    </div>
    <InstancePicker v-else-if="!connected" />
    <ChatShell v-else />
    <!-- The window draws no status bar of its own, so a link's destination is
         announced beside the pointer instead. -->
    <LinkPreview />
    <!-- The window is frameless, so the grips that resize it are drawn here, in
         every screen, on top of everything else. -->
    <WindowResizeHandles />
  </TooltipProvider>
</template>

<style scoped>
.booting {
  height: 100%;
  display: grid;
  place-items: center;
  color: var(--text-muted);
  /* Nothing to interact with here, so the whole screen can move the window. */
  -webkit-app-region: drag;
  background:
    radial-gradient(1200px 600px at 50% -10%, color-mix(in srgb, var(--accent) 10%, transparent), transparent),
    var(--bg);
}
</style>