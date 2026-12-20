/**
 * Optional runtime configuration, loaded from `opencode-projects-studio.json` served at
 * the site root (i.e. `public/opencode-projects-studio.json`, copied into the build).
 *
 * It is a plain static file, so it can be edited on a running deployment and
 * picked up on the next reload — no rebuild or restart needed. A missing or
 * invalid file is treated as an empty config, so the app keeps its defaults.
 *
 * It carries two pattern lists. `hideProjects` keeps projects out of the
 * sidebar. `privateProjects` is the stronger claim: the conversation-search
 * service leaves those projects out of every search and listing that is not
 * scoped to the project itself, and the app keeps them out of its cross-project
 * lists for the same reason. Both are written through the desktop bridge, since
 * a browser cannot write the served file.
 */
import { desktopBridge } from "@/api/desktop"

/**
 * Projects named by one of the `*Projects` patterns. Each entry matches either
 * the project's folder name (when it has no `/`) or its absolute canonical
 * directory (when it does). `*` matches any run of characters except `/`, and
 * `**` matches any run including `/`.
 *
 * Examples:
 *   "scratch"                    the folder named `scratch`, anywhere
 *   "sandbox-*"                  folders named `sandbox-…`
 *   "/home/me/repo"              exactly that project
 *   "/home/me/archive/**"        everything under that directory
 *   "root"                       the root project (canonical "/")
 */
export type ProjectPatterns = string[]

export interface RuntimeConfig {
  /** Projects to omit from the sidebar. */
  hideProjects?: ProjectPatterns
  /**
   * Projects whose conversations are private: search and the cross-project
   * lists show them only while that project is the open one.
   */
  privateProjects?: ProjectPatterns
  /**
   * Optional Electron accelerator for a global shortcut that hides/reveals the
   * studio window. The main process registers and watches it; the renderer
   * only carries the field for completeness.
   */
  toggleWindowShortcut?: string
}

const CONFIG_URL = `${import.meta.env.BASE_URL}opencode-projects-studio.json`

/** Compile one project pattern: `*` = any run, `**` = any run including `/`. */
function compilePattern(pattern: string): RegExp {
  let source = ""
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        source += ".*"
        i++
      } else {
        source += "[^/]*"
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }
  }
  return new RegExp(`^${source}$`)
}

/** The directory without trailing slashes, or `/` for the root. */
export function normalizeDirectory(directory: string): string {
  const trimmed = directory.replace(/\/+$/, "")
  return trimmed || "/"
}

/**
 * Whether a project's canonical directory is named by the configured patterns.
 * A pattern with no `/` is matched against the folder name, so it names that
 * folder anywhere; one with a `/` is matched against the whole path.
 */
export function matchesProject(path: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns?.length) return false
  const target = normalizeDirectory(path)
  // A `/` project has no folder name; the UI calls it "root", so match that.
  const basename = target === "/" ? "root" : (target.split("/").filter(Boolean).pop() ?? target)
  return patterns.some(
    (pattern) => pattern !== "" && compilePattern(pattern).test(pattern.includes("/") ? target : basename),
  )
}

/** Whether a project's canonical directory is excluded from the sidebar. */
export function isProjectHidden(path: string, patterns: readonly string[] | undefined): boolean {
  return matchesProject(path, patterns)
}

/** Whether a project's conversations are private to that project. */
export function isProjectPrivate(path: string, patterns: readonly string[] | undefined): boolean {
  return matchesProject(path, patterns)
}

/**
 * Whether a conversation in `directory` may show in a cross-project list while
 * `open` is the app's active project.
 *
 * A private project's conversations belong to that project alone: they are
 * visible while it is open, and nowhere else.
 */
export function visibleAcrossProjects(
  directory: string | null | undefined,
  patterns: readonly string[] | undefined,
  open: string | null | undefined,
): boolean {
  if (!directory || !isProjectPrivate(directory, patterns)) return true
  if (!open) return false
  const target = normalizeDirectory(directory)
  const active = normalizeDirectory(open)
  return target === active || target.startsWith(`${active}/`)
}

let pending: Promise<RuntimeConfig> | null = null

/** Keep only the settings we understand, so a malformed file cannot break us. */
function normalizeConfig(data: unknown): RuntimeConfig {
  if (!data || typeof data !== "object") return {}
  const config: RuntimeConfig = {}
  for (const key of ["hideProjects", "privateProjects"] as const) {
    const raw = (data as Record<string, unknown>)[key]
    if (!Array.isArray(raw)) continue
    const list = raw.filter((entry): entry is string => typeof entry === "string" && entry !== "")
    if (list.length) config[key] = list
  }
  const shortcut = (data as Record<string, unknown>).toggleWindowShortcut
  if (typeof shortcut === "string" && shortcut.trim() !== "") config.toggleWindowShortcut = shortcut.trim()
  return config
}

/** Fetch the runtime config once; resolves to `{}` when absent or invalid. */
export function loadRuntimeConfig(): Promise<RuntimeConfig> {
  if (!pending) {
    pending = fetch(CONFIG_URL, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : {}))
      .catch(() => ({}))
      .then(normalizeConfig)
  }
  return pending
}

/**
 * One project list, from wherever it can actually be read.
 *
 * The desktop app reads the file itself, so what it wrote is what it sees; a
 * browser falls back to the copy served at the site root, which is read-only.
 */
async function loadProjectList(
  key: "hideProjects" | "privateProjects",
  read: () => Promise<string[]> | undefined,
): Promise<ProjectPatterns> {
  try {
    const fromFile = read()
    if (fromFile) return await fromFile
  } catch {
    /* fall through to the served file */
  }
  const config = await loadRuntimeConfig()
  return config[key] ?? []
}

/** The `hideProjects` patterns, from the config file or the served copy. */
export function loadHiddenProjects(): Promise<ProjectPatterns> {
  return loadProjectList("hideProjects", () => desktopBridge()?.config?.hiddenProjects())
}

/** The `privateProjects` patterns, from the config file or the served copy. */
export function loadPrivateProjects(): Promise<ProjectPatterns> {
  return loadProjectList("privateProjects", () => desktopBridge()?.config?.privateProjects())
}

/** Replace one project list in the config file, when the desktop app can write it. */
function saveProjectList(
  patterns: string[],
  write: ((list: string[]) => Promise<{ ok: boolean; error?: string }>) | undefined,
  needsDesktop: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!write) return Promise.resolve({ ok: false, error: needsDesktop })
  return write(patterns)
}

/** Replace the `hideProjects` list in the config file. */
export function saveHiddenProjects(patterns: string[]): Promise<{ ok: boolean; error?: string }> {
  return saveProjectList(
    patterns,
    desktopBridge()?.config?.setHiddenProjects,
    "Hiding projects needs the desktop app.",
  )
}

/** Replace the `privateProjects` list in the config file. */
export function savePrivateProjects(patterns: string[]): Promise<{ ok: boolean; error?: string }> {
  return saveProjectList(
    patterns,
    desktopBridge()?.config?.setPrivateProjects,
    "Marking projects private needs the desktop app.",
  )
}
