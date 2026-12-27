<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue"
import { playReplyWaveChime } from "@/stores/attention"

/**
 * The new-reply wave: a large green-rimmed circle pinned to the bottom centre of
 * the window that grows until its diameter carries it completely off screen. It
 * plays when a reply finishes while the reader is somewhere above it, together
 * with the incoming-message chime (unless notifications are muted). The whole
 * thing is decoration, so it takes no pointer events and is hidden from
 * assistive technology; the "scroll to the end" button and the reply itself are
 * what tell the reader there is something below.
 */
const props = defineProps<{ trigger: number }>()

const playing = ref(false)
const playID = ref(0)
let timer: number | undefined

/** Long enough for the circle to grow past every edge, plus a small margin. */
const PLAY_MS = 1900

function play() {
  if (timer !== undefined) window.clearTimeout(timer)
  playID.value += 1
  playing.value = true
  playReplyWaveChime()
  timer = window.setTimeout(() => {
    playing.value = false
    timer = undefined
  }, PLAY_MS)
}

watch(
  () => props.trigger,
  (value, previous) => {
    if (value > previous) play()
  },
)

onBeforeUnmount(() => {
  if (timer !== undefined) window.clearTimeout(timer)
})
</script>

<template>
  <div v-if="playing" :key="playID" class="reply-wave" aria-hidden="true">
    <div class="circle"></div>
  </div>
</template>

<style scoped>
/* A fixed full-window layer: the circle sweeps across the header, sidebar,
   composer and source-control panel too, and is clipped only by the window's
   own edges. It sits above dialogs and tooltips, under the image lightbox. */
.reply-wave {
  position: fixed;
  inset: 0;
  z-index: 150;
  overflow: hidden;
  pointer-events: none;
}
/* A 100vmax circle whose centre sits 60vmax below the bottom edge of the
   window. Its starting diameter (130vmax) already puts a cap of the outer rim
   in view at the bottom centre, so the sweep begins on the first frame, and it
   grows to 410vmax in diameter — far enough that even the inner edge of the
   rim gradient has passed every corner of the window when the animation ends.
   The interior is transparent: only the rim carries colour, so nothing is left
   tinted behind it. */
.circle {
  position: absolute;
  left: 50%;
  top: calc(100% + 60vmax);
  width: 100vmax;
  height: 100vmax;
  margin: -50vmax 0 0 -50vmax;
  border-radius: 50%;
  transform-origin: center;
  will-change: transform, opacity;
  background: radial-gradient(
    circle,
    rgba(34, 197, 94, 0) 0%,
    rgba(34, 197, 94, 0) 84%,
    rgba(22, 163, 74, 0.1) 87%,
    rgba(74, 222, 128, 0.26) 91%,
    rgba(110, 231, 153, 0.4) 95%,
    rgba(167, 243, 190, 0.52) 98%,
    rgba(134, 239, 172, 0.22) 100%
  );
  box-shadow:
    0 0 0 1px rgba(187, 247, 208, 0.32),
    0 0 22px 4px rgba(74, 222, 128, 0.26),
    0 0 68px 10px rgba(22, 163, 74, 0.16);
  animation: reply-circle-grow 1800ms cubic-bezier(0.32, 0.08, 0.24, 1) both;
}
@keyframes reply-circle-grow {
  0% {
    transform: scale(1.3);
  }
  100% {
    transform: scale(4.1);
  }
}
</style>
