/**
 * The studio's runtime config file, `opencode-projects-studio.json`.
 *
 * The file is served at the site root, so the renderer reads it over HTTP; the
 * sidebar's project actions are the only writers, and they live here because a
 * browser page cannot write the file a static server is reading. It stays small
 * on purpose — the project lists today — and every write preserves the keys it
 * does not own, so hand-written settings survive.
 *
 * `hideProjects` keeps a project out of the sidebar. `privateProjects` is the
 * stronger claim: the conversation-search service (and the read-session helper)
 * leave those projects out of every search and listing that is not scoped to
 * the project itself. Both are pattern lists with the same syntax.
 *
 * `toggleWindowShortcut` is an optional Electron accelerator that registers a
 * global shortcut to hide or reveal the studio window in the main process.
 */
const fs = require("node:fs")
const path = require("node:path")

/** Parse the file, treating a missing or malformed one as empty. */
function read(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Keep only the strings we understand, in order, without duplicates. */
function normalizePatterns(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry === "string" && entry !== "") seen.add(entry)
  }
  return [...seen]
}

/**
 * Compile one project pattern to a regular expression.
 *
 * `*` matches any run of characters except `/`, `**` any run including `/`, and
 * everything else is literal. A pattern without a `/` is matched against the
 * folder name, so it names that folder anywhere; one with a `/` is matched
 * against the whole path.
 */
function patternRegex(pattern) {
  let source = ""
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]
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
function normalizeDirectory(directory) {
  const trimmed = String(directory ?? "").replace(/\/+$/, "")
  return trimmed || "/"
}

/**
 * Whether a canonical project directory is named by any of `patterns`.
 *
 * This is the one matcher the renderer and the search service share, so a
 * project the sidebar marks private is exactly the one search refuses to hand
 * out.
 */
function matchesProject(directory, patterns) {
  if (!directory || !Array.isArray(patterns) || patterns.length === 0) return false
  const target = normalizeDirectory(directory)
  // A `/` project has no folder name; the UI calls it "root", so match that.
  const basename = target === "/" ? "root" : (target.split("/").filter(Boolean).pop() ?? target)
  return patterns.some(
    (pattern) => pattern !== "" && patternRegex(pattern).test(pattern.includes("/") ? target : basename),
  )
}

/** The `hideProjects` list as stored, or `[]`. */
function hiddenProjects(file) {
  return normalizePatterns(read(file).hideProjects)
}

/** The `privateProjects` list as stored, or `[]`. */
function privateProjects(file) {
  return normalizePatterns(read(file).privateProjects)
}

/** The optional global toggle-window accelerator as stored, or `""`. */
function toggleWindowShortcut(file) {
  const value = read(file).toggleWindowShortcut
  return typeof value === "string" ? value.trim() : ""
}

/** Replace one project list, keeping every other key in the file. */
function setList(file, key, patterns) {
  const list = normalizePatterns(patterns)
  try {
    const config = { ...read(file) }
    if (list.length) config[key] = list
    else delete config[key]

    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  }
}

/**
 * Replace `hideProjects`, keeping every other key in the file.
 *
 * A pretty-printed file is written so the result stays hand-editable, matching
 * the committed example.
 */
function setHiddenProjects(file, patterns) {
  return setList(file, "hideProjects", patterns)
}

/** Replace `privateProjects`, keeping every other key in the file. */
function setPrivateProjects(file, patterns) {
  return setList(file, "privateProjects", patterns)
}

/** Replace `toggleWindowShortcut`, keeping every other key in the file. */
function setToggleWindowShortcut(file, accelerator) {
  const value = typeof accelerator === "string" ? accelerator.trim() : ""
  try {
    const config = { ...read(file) }
    if (value) config.toggleWindowShortcut = value
    else delete config.toggleWindowShortcut

    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  }
}

module.exports = {
  read,
  normalizeDirectory,
  matchesProject,
  hiddenProjects,
  setHiddenProjects,
  privateProjects,
  setPrivateProjects,
  toggleWindowShortcut,
  setToggleWindowShortcut,
}
