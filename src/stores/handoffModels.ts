import { computed, watch } from "vue"
import { desktopBridge, type StudioModelList, type StudioModelOffer } from "@/api/desktop"
import { useServer } from "./server"
import { modelKey, useStarredModels } from "./starredModels"

/**
 * Publish the models a launcher may offer for its next conversation.
 *
 * The list a reader curates by starring models lives in this window's
 * `localStorage`, so the launcher cannot read it from disk: it is pushed here to
 * the main process, which serves it at the loopback endpoint's `GET /models`.
 * That endpoint is also where the launcher hands a conversation over, so one
 * connection answers both questions — which project, and on what.
 *
 * Pushed rather than pulled, because the list changes for reasons a request
 * cannot predict: the catalogue arriving is what finally gives the starred keys
 * names, a star can be added while the launcher is closed, and pinning a default
 * changes what "no model tag" means. The watcher below runs on all of them.
 */
export function useHandoffModels() {
  const server = useServer()
  const { keys } = useStarredModels()

  /** The effort levels (variant ids) a catalogue model offers. */
  function variantsOf(info: { variants?: { id: string }[] } | undefined): string[] {
    const out: string[] = []
    for (const variant of info?.variants ?? []) {
      const id = typeof variant?.id === "string" ? variant.id.trim() : ""
      if (id && !out.includes(id)) out.push(id)
    }
    return out
  }

  function findModel(providerID: string, id: string) {
    return server.models.value.find(
      (model) =>
        model.providerID === providerID && (model.id === id || model.modelID === id),
    )
  }

  /**
   * The starred models this server offers, in the order they were starred.
   *
   * A key naming a model this server does not have stays stored but is left
   * out here, and so is one whose provider is disconnected: offering a model
   * that cannot run would only fail after the launcher had handed the
   * conversation over.
   */
  const favorites = computed<StudioModelOffer[]>(() => {
    const out: StudioModelOffer[] = []
    for (const key of keys.value) {
      const info = server.models.value.find((model) => modelKey(model.providerID, model.id) === key)
      if (!info || info.enabled === false) continue
      const provider = server.providerGroups.value.find((group) => group.providerID === info.providerID)
      if (provider && !provider.connected) continue
      out.push({
        providerID: info.providerID,
        id: info.id,
        name: info.name || info.id,
        providerName: provider?.providerName || info.providerID,
        variants: variantsOf(info),
      })
    }
    return out
  })

  /**
   * The model a new conversation starts on, in the same offer shape so a
   * launcher can offer its effort levels when no model tag is set.
   */
  const defaultOffer = computed<StudioModelOffer | null>(() => {
    const ref_ = server.defaultModel.value
    if (!ref_) return null
    const info = findModel(ref_.providerID, ref_.id)
    const provider = server.providerGroups.value.find(
      (group) => group.providerID === (info?.providerID ?? ref_.providerID),
    )
    return {
      providerID: ref_.providerID,
      id: ref_.id,
      name: info?.name || info?.id || ref_.id,
      providerName: provider?.providerName || info?.providerID || ref_.providerID,
      variants: variantsOf(info),
    }
  })

  const list = computed<StudioModelList>(() => ({
    favorites: favorites.value,
    // `null` while nothing is pinned: a new conversation then follows the
    // server's own choice, and the launcher says so rather than naming a model.
    default: defaultOffer.value,
  }))

  watch(
    list,
    (next) => {
      desktopBridge()?.studio?.publishModels(next)
    },
    { deep: true, immediate: true },
  )
}
