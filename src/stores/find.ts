import { ref } from "vue"

/**
 * In-conversation find (Ctrl+F).
 *
 * This searches the conversation on screen, the way a browser's find bar
 * searches a page: Ctrl+F opens a bar over the thread, every occurrence is
 * highlighted, and Enter / Shift+Enter walk them. It is deliberately separate
 * from the conversation search on Alt+F, which searches *across* conversations
 * through the search service.
 */
export const findOpen = ref(false)

/**
 * Bumped whenever Ctrl+F is pressed, including while the bar is already open, so
 * the field can take focus and select its text — the browser's own find bar does
 * the same, letting the next word replace the previous one.
 */
export const findFocusRequest = ref(0)

/**
 * The term a fresh find opens with, e.g. the conversation-search query when one
 * of its results is picked, so the find bar starts on the reason the
 * conversation was opened.
 */
export const findSeed = ref("")

/**
 * Bumped each time a search view seeds a term. Picking another result with the
 * same query is still a new request: the conversation changes underneath, and
 * the find bar has to jump to that thread's first match.
 */
export const findSeedRequest = ref(0)

/**
 * Bumped whenever the find bar moves the thread to a match.
 *
 * The thread follows the live end while the reader is there, and a find jump is
 * the reader leaving it: the bar takes them to a match somewhere above, so the
 * follow has to stand down or the next growth of a streaming reply drags the
 * view off the match. The bar being open on its own says nothing — a reader at
 * the end who searches is still reading the end, and the reply has to keep
 * following under them.
 */
export const findJumpRequest = ref(0)

export function openFind(seed?: string) {
  if (seed !== undefined) {
    findSeed.value = seed
    findSeedRequest.value += 1
  }
  findOpen.value = true
  findFocusRequest.value += 1
}

export function closeFind() {
  findOpen.value = false
  // A seed belongs to the conversation it was picked for; Ctrl+F reopening the
  // bar afterwards starts empty, as it always has.
  findSeed.value = ""
}
