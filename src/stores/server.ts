import { computed, ref } from "vue"
import { ServerError, type ServerClient } from "@/api/client"
import { normalizeOrigin } from "@/api/discovery"
import { isRootDirectory } from "@/api/types"
import type {
  AgentInfo,
  CommandInfo,
  LocationInfo,
  ModelInfo,
  ModelRef,
  ProjectInfo,
  ProviderInfo,
  ServerConfig,
} from "@/api/types"

const PREFS_KEY = "opencode-projects-studio.prefs"

interface Preferences {
  [origin: string]: { model?: ModelRef; directory?: string }
}

function loadPrefs(): Preferences {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as Preferences
    const merged: Preferences = {}
    for (const [key, value] of Object.entries(parsed)) {
      const origin = normalizeOrigin(key) ?? key
      merged[origin] = { ...merged[origin], ...value }
    }
    return merged
  } catch {
    return {}
  }
}

const prefs = ref<Preferences>(loadPrefs())

function persistPrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs.value))
  } catch {
    /* ignore */
  }
}

export interface ModelChoice {
  providerID: string
  providerName: string
  connected: boolean
  model: ModelInfo
}

export interface ModelGroup {
  providerID: string
  providerName: string
  connected: boolean
  models: ModelInfo[]
}

const origin = ref<string | null>(null)
const locationInfo = ref<LocationInfo | null>(null)
const config = ref<ServerConfig | null>(null)
const agents = ref<AgentInfo[]>([])
const providers = ref<ProviderInfo[]>([])
const models = ref<ModelInfo[]>([])
const projects = ref<ProjectInfo[]>([])
/**
 * The slash commands the server can run here, as the composer's `/` menu lists
 * them. Kept beside the rest of the per-project catalogue because it is
 * refreshed exactly when they are.
 */
const commands = ref<CommandInfo[]>([])
const selectedDirectory = ref<string | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)

/**
 * The agent every session runs on.
 *
 * The app runs everything on `build`. The tutor became a project with its own
 * AGENTS.md and the local-machine agent was a second copy of build, so nothing
 * picks an agent any more: no picker, no saved preference, no `?agent=` param.
 */
const agent = "build"

const selectedModel = ref<ModelRef | null>(null)

/** A provider is "connected" when it is not explicitly disabled. */
function providerConnected(provider: ProviderInfo): boolean {
  return provider.activation !== "disabled"
}

/** Providers with their models, connected ones first, then alphabetically. */
const providerGroups = computed<ModelGroup[]>(() => {
  const byProvider = new Map<string, ModelInfo[]>()
  for (const model of models.value) {
    const list = byProvider.get(model.providerID) ?? []
    list.push(model)
    byProvider.set(model.providerID, list)
  }
  return providers.value
    .filter((provider) => (byProvider.get(provider.id)?.length ?? 0) > 0)
    .map((provider) => ({
      providerID: provider.id,
      providerName: provider.name || provider.id,
      connected: providerConnected(provider),
      models: (byProvider.get(provider.id) ?? []).slice().sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id)),
    }))
    .sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1
      return a.providerName.localeCompare(b.providerName)
    })
})

const modes = computed<AgentInfo[]>(() => agents.value.filter((item) => item.mode === "primary" && !item.hidden))

const selectedAgentInfo = computed<AgentInfo | undefined>(() =>
  modes.value.find((item) => item.id === agent),
)

const selectedModelInfo = computed<ModelInfo | undefined>(() => {
  const ref_ = selectedModel.value
  if (!ref_) return undefined
  return models.value.find((item) => item.providerID === ref_.providerID && (item.id === ref_.id || item.modelID === ref_.id))
})

/** Variant names available for the selected model (reasoning effort, etc.). */
const selectedModelVariants = computed<string[]>(() => (selectedModelInfo.value?.variants ?? []).map((v) => v.id))

/** Currently selected variant for the selected model. */
const selectedVariant = computed<string | undefined>(() => selectedModel.value?.variant)

function parseModelString(value: ServerConfig["model"]): ModelRef | null {
  if (!value) return null
  if (typeof value === "object") return { providerID: value.providerID, id: value.model, variant: value.variant }
  const [providerID, ...rest] = value.split("/")
  const id = rest.join("/")
  if (!providerID || !id) return null
  return { providerID, id }
}

/** Attach the remembered variant, when the model still offers it. */
function withVariant(ref_: ModelRef): ModelRef {
  const info = models.value.find((item) => item.providerID === ref_.providerID && item.id === ref_.id)
  if (ref_.variant && info?.variants?.some((v) => v.id === ref_.variant)) return ref_
  const { variant: _drop, ...rest } = ref_
  return rest
}

/**
 * Whether a model reference is still in the server's catalogue.
 *
 * A conversation remembers the model it ran on, but a provider can be disabled
 * or a model withdrawn, and one that is gone cannot run. The catalogue is only
 * trusted once it has loaded — an empty list means "not asked yet", not "nothing
 * available" — so a reference is kept until there is something to judge it by.
 */
function isModelAvailable(ref_: ModelRef | null | undefined): boolean {
  if (!ref_) return false
  if (!models.value.length) return true
  const info = models.value.find(
    (item) => item.providerID === ref_.providerID && (item.id === ref_.id || item.modelID === ref_.id),
  )
  if (!info || info.enabled === false) return false
  const provider = providers.value.find((item) => item.id === ref_.providerID)
  // A missing provider record means the catalogue is still arriving; trust the model.
  return !provider || providerConnected(provider)
}

/**
 * Resolve the same default the server would use when a prompt omits a model:
 * saved pref → agent model → config.model → the first enabled model whose
 * provider is available.
 */
function resolveDefaultModel(): ModelRef | null {
  const defaults = prefs.value[origin.value ?? ""] ?? {}
  // The remembered choice wins, but only while the server still offers it: a
  // model withdrawn from a provider must not strand every new conversation.
  if (defaults.model && isModelAvailable(defaults.model)) return withVariant(defaults.model)
  const agentModel = selectedAgentInfo.value?.model
  if (agentModel) return withVariant(agentModel)
  const cfgModel = parseModelString(config.value?.model)
  if (cfgModel) return withVariant(cfgModel)
  const available = new Set(providerGroups.value.filter((group) => group.connected).map((group) => group.providerID))
  const first = models.value.find((model) => available.has(model.providerID) && model.enabled !== false)
  if (first) return { providerID: first.providerID, id: first.id }
  return null
}

export function useServer() {
  /**
   * The model a brand-new conversation starts on: the last one the user picked
   * here, or the server's own default while nothing has been chosen yet.
   */
  const defaultModel = computed<ModelRef | null>(() => resolveDefaultModel())

  function applyDefaults() {
    selectedModel.value = resolveDefaultModel()
  }

  /**
   * Point the picker at the conversation being opened.
   *
   * A conversation runs on the model it was started on, so that is what the
   * picker shows — a choice made for some other conversation is not forced on
   * it. Only when that model is no longer offered does the conversation fall
   * back to the current default, which is the last model picked anywhere.
   */
  function applySessionModel(model: ModelRef | null | undefined) {
    selectedModel.value = isModelAvailable(model) ? withVariant(model as ModelRef) : resolveDefaultModel()
  }

  /**
   * Wait out the server's own catalogue start-up.
   *
   * A location that has just been materialized answers `/api/model` from the
   * built-in catalogue for a moment before the user's configured provider models
   * are merged in — on a cold project AnonRouter offers the three models
   * models.dev knows instead of the ~265 its config defines, and the picker keeps
   * that short list for the whole session. Asking again until the answer stops
   * changing is what fills it. It runs in the background: the load itself does
   * not wait on a fix that only the picker needs.
   */
  async function settleModels(client: ServerClient, directory: string | undefined, first: ModelInfo[]) {
    const owner = origin.value
    let list = first
    let changed = false
    // About a second of patience: the merge is a config read, not a request.
    // A warm catalogue never changes, so the loop simply gives up.
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      // A project switch while this is in flight leaves it writing another
      // project's catalogue.
      if (origin.value !== owner || selectedDirectory.value !== (directory ?? null)) return
      const next = await client.models({ directory }).catch(() => null)
      if (!next) return
      if (next.length !== list.length) {
        list = next
        changed = true
        models.value = next
        continue
      }
      // Stable after having moved: the merge is done. Stable and never moved:
      // this location was already warm, and a few more beats will not change it.
      if (changed || attempt >= 4) return
    }
  }

  /**
   * Whether a project directory's folder has been removed.
   *
   * Only the server's `LocationNotFoundError` answers yes. Everything else — a
   * timeout, an unreachable server — says nothing about the folder, so it is left
   * for `load` to report as the ordinary failure it is.
   */
  async function locationMissing(client: ServerClient, directory: string): Promise<boolean> {
    try {
      await client.location({ directory })
      return false
    } catch (cause) {
      return cause instanceof ServerError && cause.locationNotFound
    }
  }

  async function load(client: ServerClient, instanceOrigin: string, directory?: string) {
    const changedOrigin = origin.value !== instanceOrigin
    origin.value = instanceOrigin
    loading.value = true
    error.value = null

    // Apply the saved model synchronously so the UI never flashes the default
    // before the persisted choice loads.
    const saved = prefs.value[instanceOrigin] ?? {}
    if (saved.model) selectedModel.value = saved.model

    try {
      // Never scope a request to `/`: opencode would resolve — and so create —
      // a project for it, which is exactly the stray "root" the sidebar hides.
      if (isRootDirectory(directory)) directory = undefined
      // A directory whose folder has been removed answers `LocationNotFoundError`,
      // and that is *not* the same as a fresh connect with nothing chosen yet —
      // only the latter should fall back to the server's own directory. Telling
      // the two apart is what keeps a project that cannot be opened from turning
      // into a silent landing somewhere else. At startup there is nothing to stay
      // on, so the fallback stays, but the remembered directory is forgotten: the
      // project may simply have been moved, and the caller opens the most recent
      // one from the list anyway, which is where it now lives.
      let gone = false
      let location: LocationInfo | null = null
      if (directory) {
        location = await client.location({ directory }).catch((cause) => {
          gone = cause instanceof ServerError && cause.locationNotFound
          return null
        })
      }
      let dir = directory && location ? directory : undefined
      if (!dir || !location) {
        location = await client.location().catch(() => null)
        dir = location?.directory ?? undefined
        if (gone && directory) {
          // Never a red banner for a path the user did not pick in this session:
          // a moved or deleted project keeps its conversations listed in the
          // sidebar under its current location, and the caller picks the newest
          // project from there. Dropping the remembered path also keeps the next
          // startup from asking about it again.
          clearSavedDirectory()
        }
      }
      locationInfo.value = location
      selectedDirectory.value = dir ?? null

      const [cfg, agentList, providerList, modelList, projectList, commandList] = await Promise.all([
        client.config({ directory: dir }).catch(() => null),
        client.agents({ directory: dir }).catch(() => [] as AgentInfo[]),
        client.providers({ directory: dir }).catch(() => [] as ProviderInfo[]),
        client.models({ directory: dir }).catch(() => [] as ModelInfo[]),
        client.projects().catch(() => [] as ProjectInfo[]),
        client.commands({ directory: dir }).catch(() => [] as CommandInfo[]),
      ])
      config.value = cfg
      agents.value = agentList
      providers.value = providerList
      models.value = modelList
      // The catalogue can land incomplete on a location the server has just
      // materialized; settle it without holding up the rest of the load.
      void settleModels(client, dir, modelList)
      // Kept whole: the sidebar decides what to show, because hiding a project
      // has to be reversible without a refetch.
      projects.value = projectList
      commands.value = commandList
      // Don't clobber the current agent/model when only switching project.
      if (changedOrigin || !selectedModel.value) applyDefaults()
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    } finally {
      loading.value = false
    }
  }

  function savedDirectory(instanceOrigin: string): string | undefined {
    return prefs.value[instanceOrigin]?.directory
  }

  function applySavedPrefs(instanceOrigin: string) {
    const saved = prefs.value[instanceOrigin] ?? {}
    if (saved.model) selectedModel.value = saved.model
  }

  function setDirectory(dir: string) {
    // `/` is never a project the app should point at; persisting it would make
    // the next startup resolve — and so recreate — opencode's root project.
    if (isRootDirectory(dir)) return
    selectedDirectory.value = dir
    const key = origin.value
    if (key) {
      prefs.value = { ...prefs.value, [key]: { ...prefs.value[key], directory: dir } }
      persistPrefs()
    }
  }

  /** Drop the remembered directory, so a deleted project is not restored. */
  function clearSavedDirectory() {
    const key = origin.value
    if (!key) return
    const current = prefs.value[key]
    if (!current?.directory) return
    const { directory: _drop, ...rest } = current
    prefs.value = { ...prefs.value, [key]: rest }
    persistPrefs()
  }

  function reset() {
    origin.value = null
    locationInfo.value = null
    config.value = null
    agents.value = []
    providers.value = []
    models.value = []
    projects.value = []
    commands.value = []
    selectedDirectory.value = null
    selectedModel.value = null
  }

  /**
   * Drop a project from the known list after it has been deleted.
   *
   * The row is gone from the server's database, but this keeps the sidebar from
   * asking about it again in the meantime — and, more importantly, keeps any
   * request scoped to its directory from making the server resolve (and so
   * recreate) it.
   */
  function removeProject(canonical: string) {
    projects.value = projects.value.filter((project) => project.canonical !== canonical)
  }

  /**
   * Forget which project is open, for when the last one is gone.
   *
   * The location has to go too: it names the directory of the last request, and
   * leaving it in place would make the very next instance-scoped request resolve
   * — and so recreate — the project that was just deleted. The remembered
   * directory goes with it, for the same reason, one startup later.
   */
  function clearProject() {
    selectedDirectory.value = null
    locationInfo.value = null
    clearSavedDirectory()
  }

  function setModel(model: ModelRef) {
    const next = withVariant({ providerID: model.providerID, id: model.id })
    selectedModel.value = next
    const key = origin.value ?? ""
    prefs.value = { ...prefs.value, [key]: { ...prefs.value[key], model: next } }
    persistPrefs()
  }

  function setVariant(variant: string) {
    if (!selectedModel.value) return
    const next = { ...selectedModel.value, variant }
    selectedModel.value = next
    const key = origin.value ?? ""
    prefs.value = { ...prefs.value, [key]: { ...prefs.value[key], model: next } }
    persistPrefs()
  }

  /** The directory that scopes all instance requests (the selected project). */
  const directory = computed(() => selectedDirectory.value ?? locationInfo.value?.directory ?? undefined)

  return {
    locationInfo,
    locationMissing,
    config,
    agents,
    providers,
    models,
    projects,
    commands,
    selectedDirectory,
    loading,
    error,
    modes,
    providerGroups,
    agent,
    selectedAgentInfo,
    selectedModel,
    selectedModelInfo,
    selectedModelVariants,
    selectedVariant,
    defaultModel,
    directory,
    load,
    setDirectory,
    savedDirectory,
    clearSavedDirectory,
    applySavedPrefs,
    applySessionModel,
    reset,
    removeProject,
    clearProject,
    setModel,
    setVariant,
  }
}
