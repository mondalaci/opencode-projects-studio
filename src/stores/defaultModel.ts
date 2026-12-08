import { ref } from "vue"
import type { ModelRef } from "@/api/types"

/**
 * The model a new conversation starts on, when the user has pinned one.
 *
 * This is deliberately separate from the model the picker shows for the open
 * conversation: choosing a model while reading a conversation belongs to that
 * conversation, while the default belongs to the next one. One default is kept
 * for the whole app rather than per server or per project — it is a preference
 * about which model should do fresh work, and the app is one workspace.
 *
 * `null` means "nothing pinned": new conversations then follow the server's own
 * default (the agent's model, then the config's, then the first available one).
 * A pinned model this server does not offer is treated the same way, so a
 * server switch cannot strand every new conversation on a model that is gone.
 */

const STORAGE_KEY = "opencode-projects-studio.default-model"

/** A `ModelRef` reduced to its identity: a default carries no effort variant. */
function load(): ModelRef | null {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as unknown
    if (!raw || typeof raw !== "object") return null
    const value = raw as Partial<ModelRef>
    if (typeof value.providerID !== "string" || typeof value.id !== "string") return null
    return { providerID: value.providerID, id: value.id }
  } catch {
    return null
  }
}

const selected = ref<ModelRef | null>(load())

function persist() {
  try {
    if (selected.value) localStorage.setItem(STORAGE_KEY, JSON.stringify(selected.value))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* ignore: storing is a convenience, not a requirement */
  }
}

export function useDefaultModel() {
  /** Pin a model as the default for new conversations. */
  function set(providerID: string, modelID: string) {
    selected.value = { providerID, id: modelID }
    persist()
  }

  /** Drop the pin, so new conversations follow the server's own default again. */
  function clear() {
    selected.value = null
    persist()
  }

  function isDefault(providerID: string, modelID: string): boolean {
    return selected.value?.providerID === providerID && selected.value.id === modelID
  }

  return { defaultModel: selected, set, clear, isDefault }
}
