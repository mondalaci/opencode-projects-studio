import { computed, ref } from "vue"
import { configWritable } from "@/api/desktop"
import {
  isProjectPrivate,
  loadPrivateProjects,
  normalizeDirectory,
  savePrivateProjects,
  visibleAcrossProjects,
} from "./runtimeConfig"
import { useServer } from "./server"

/**
 * The projects whose conversations are private to that project.
 *
 * The list is the runtime config's `privateProjects`, a set of patterns with the
 * same syntax as `hideProjects`: a bare name marks that folder anywhere, a path
 * marks one project. Unlike hiding, privacy is a claim about content rather than
 * about the sidebar — the search service refuses to hand these conversations to
 * anything that is not scoped to the project, and the app's own cross-project
 * lists apply the same rule.
 *
 * Writing needs the desktop app; a browser still honours the served file but
 * reports that it cannot change it.
 */
const patterns = ref<string[]>([])
const loaded = ref(false)
const saving = ref(false)
const error = ref<string | null>(null)

export function usePrivateProjects() {
  const { directory } = useServer()

  /** Whether the private list can be saved (the desktop app, not a browser). */
  const writable = computed(() => configWritable())

  /** Whether a project directory is currently private. */
  function isPrivate(path: string | null | undefined): boolean {
    if (!path) return false
    return isProjectPrivate(path, patterns.value)
  }

  /**
   * Whether a conversation in `path` may appear in a list that spans projects:
   * true unless it is private and `path` is not the open project.
   */
  function visible(path: string | null | undefined): boolean {
    return visibleAcrossProjects(path, patterns.value, directory.value)
  }

  /** Read the stored list. Safe to call again; the last read wins. */
  async function load() {
    try {
      patterns.value = await loadPrivateProjects()
      error.value = null
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      loaded.value = true
    }
  }

  /** Write `next`, keeping the in-memory list only when the file took it. */
  async function persist(next: string[]): Promise<{ ok: boolean; error?: string }> {
    saving.value = true
    try {
      const result = await savePrivateProjects(next)
      if (!result.ok) {
        error.value = result.error ?? "Could not save the private projects."
        return result
      }
      patterns.value = next
      error.value = null
      return { ok: true }
    } finally {
      saving.value = false
    }
  }

  /** Mark one project private. A no-op when a pattern already covers it. */
  async function mark(path: string): Promise<{ ok: boolean; error?: string }> {
    if (isPrivate(path)) return { ok: true }
    return persist([...patterns.value, normalizeDirectory(path)])
  }

  /** Make a project public again, dropping whichever patterns matched it. */
  async function unmark(path: string): Promise<{ ok: boolean; error?: string }> {
    const next = patterns.value.filter((pattern) => !isProjectPrivate(path, [pattern]))
    if (next.length === patterns.value.length) return { ok: true }
    return persist(next)
  }

  function reset() {
    patterns.value = []
    loaded.value = false
    saving.value = false
    error.value = null
  }

  return { patterns, loaded, saving, error, writable, isPrivate, visible, load, mark, unmark, reset }
}
