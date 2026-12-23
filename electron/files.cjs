/**
 * Workspace file listing and reading, for quick open (Ctrl+P) and for the files
 * a reply links to.
 *
 * Inside a git repository the list comes from `git ls-files`, so it is both fast
 * and already filtered by the repository's ignore rules. Everywhere else a
 * bounded directory walk stands in, skipping the usual noise directories.
 */
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")

const { git, repoInfo } = require("./git.cjs")

/** Hard caps so a huge or unusual tree cannot stall the app. */
const MAX_FILES = 40_000
const MAX_DEPTH = 12
/** A glance view, not an editor: read enough to be useful, never the whole file. */
const MAX_FILE_BYTES = 256 * 1024
/**
 * An inline image travels as a data URL, so it has to stay worth a message.
 * A camera-resolution PNG can run past twenty megabytes — a 2000×2500 post
 * illustration lands around 25 — so the ceiling matches the media preview's.
 */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024
/**
 * A preview is carried the same way, base64 being a third larger than the file,
 * so the ceiling is about what the IPC copy of one file may cost rather than
 * what Chromium will decode.
 */
const MAX_MEDIA_BYTES = 32 * 1024 * 1024

/** The image formats a reply may point at, by extension. */
const IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
}

/**
 * Everything the file view can show in place of a line grid, by extension.
 *
 * The artifacts a reply links are often not text at all — a TTS sample is a WAV,
 * a screenshot is a PNG — and a link to one of them used to open on "binary file
 * — nothing to show", which reads as a broken link when the file is right there.
 * Only formats Chromium itself decodes are listed: a container it cannot play
 * would fail silently behind a player, so those stay binary.
 */
const MEDIA_MIME = {
  ...IMAGE_MIME,
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
}

const SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".gradle",
  "target",
  "vendor",
])

function toPosix(value) {
  return value.split(path.sep).join("/")
}

/** Tracked plus untracked-but-not-ignored files, relative to the repo root. */
async function listFromGit(root) {
  const result = await git(["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    timeoutMs: 30_000,
  })
  if (!result.ok) return null
  return result.stdout.split("\0").filter(Boolean)
}

/** Bounded walk used outside a repository. */
async function listFromWalk(root) {
  const files = []
  let truncated = false

  async function walk(directory, depth) {
    if (files.length >= MAX_FILES) {
      truncated = true
      return
    }
    if (depth > MAX_DEPTH) {
      truncated = true
      return
    }
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        truncated = true
        return
      }
      if (entry.name.startsWith(".") && entry.name !== ".github") continue
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        await walk(full, depth + 1)
      } else if (entry.isFile()) {
        files.push(toPosix(path.relative(root, full)))
      }
    }
  }

  await walk(root, 0)
  return { files, truncated }
}

/** Sorted workspace file list for a project directory. */
async function list(dir) {
  if (typeof dir !== "string" || !dir.trim()) return { ok: false, error: "No directory", files: [] }

  const repo = await repoInfo(dir)
  const root = repo.isRepo ? repo.root : dir

  let files = null
  let truncated = false
  if (repo.isRepo) files = await listFromGit(root)
  if (!files) {
    const walked = await listFromWalk(root)
    files = walked.files
    truncated = walked.truncated
  }
  if (files.length > MAX_FILES) {
    files = files.slice(0, MAX_FILES)
    truncated = true
  }

  files.sort((a, b) => a.localeCompare(b))
  return { ok: true, root, files, truncated, isRepo: repo.isRepo }
}

/**
 * The file a viewer path names, or null when a relative one climbs out of the
 * project it was asked about.
 *
 * A project-relative path is scoped to the project — resolved from its git root,
 * and refused when it climbs out — because that is what the file search means.
 * An absolute path, or one anchored at home with `~`, is read as it is named:
 * a reply links the plan it wrote to the artifacts tree, and that file is
 * outside every project by design. The scoping keeps a relative request honest;
 * it is not there to hide the rest of the machine from a link the reader chose
 * to click. Reading and previewing both resolve a path here, so a link lands on
 * the same file whichever of the two the view goes on to use.
 */
async function resolveTarget(dir, target) {
  if (path.isAbsolute(target) || target.startsWith("~")) return path.resolve(expandHome(target))
  const repo = await repoInfo(dir)
  const root = repo.isRepo ? repo.root : dir
  const full = path.resolve(root, target)
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  if (full !== root && !full.startsWith(prefix)) return null
  return full
}

/** Read one file for the read-only viewer. */
async function read(dir, target) {
  if (typeof dir !== "string" || typeof target !== "string" || !target) {
    return { ok: false, error: "Invalid path" }
  }

  const full = await resolveTarget(dir, target)
  if (!full) return { ok: false, error: "Path is outside the project" }

  let stat
  try {
    stat = await fs.stat(full)
  } catch {
    return { ok: false, error: "File not found" }
  }
  if (stat.isDirectory()) return { ok: false, error: "That path is a directory" }

  // Only the head of an oversized file is shown, since this is a glance, not an
  // editor.
  const handle = await fs.open(full, "r")
  try {
    const length = Math.min(stat.size, MAX_FILE_BYTES)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, 0)
    const binary = buffer.includes(0)
    if (binary) {
      return { ok: true, binary: true, size: stat.size, bytes: length, truncated: stat.size > length, text: "" }
    }
    return {
      ok: true,
      binary: false,
      size: stat.size,
      bytes: length,
      truncated: stat.size > length,
      absolute: full,
      text: buffer.toString("utf8"),
    }
  } finally {
    await handle.close()
  }
}

/**
 * Resolve a file link to the path the OS opener should be handed.
 *
 * A relative path is scoped to the project the same way `read` scopes it, while
 * an absolute path or `~`-anchored one names the file as written, since a reply
 * links artifacts outside every project. The file has to exist: handing a
 * missing path to `xdg-open` fails silently as a desktop error rather than at
 * the link that pointed nowhere.
 */
async function openTarget(dir, target) {
  if (typeof dir !== "string" || typeof target !== "string" || !target) {
    return { ok: false, error: "Invalid path" }
  }
  const full = await resolveTarget(dir, target)
  if (!full) return { ok: false, error: "Path is outside the project" }
  try {
    const stat = await fs.stat(full)
    if (stat.isDirectory()) return { ok: false, error: "That path is a directory" }
    if (!stat.isFile()) return { ok: false, error: "Not a file" }
  } catch {
    return { ok: false, error: "File not found" }
  }
  return { ok: true, path: full }
}

/**
 * A file's bytes as a data URL, with the kind its MIME type names.
 *
 * A data URL is the shape a page can show without a URL of its own: the studio
 * is served over loopback HTTP, where a path like `/home/laci/...` is a path on
 * the app's own origin, not a file.
 */
async function mediaDataUrl(file, stat, mime) {
  try {
    const buffer = await fs.readFile(file)
    return {
      ok: true,
      kind: mime.slice(0, mime.indexOf("/")),
      mime,
      size: stat.size,
      dataUrl: `data:${mime};base64,${buffer.toString("base64")}`,
    }
  } catch {
    return { ok: false, error: "Could not read the file" }
  }
}

/**
 * A media file for the file view, as a data URL it can show or play.
 *
 * A reply links what it made — a TTS sample in the artifacts tree — and the
 * click lands in the same viewer a text file does, so the path is resolved the
 * same way `read` resolves it: scoped to the project when relative, taken as
 * written when absolute. Only a known extension and a size worth carrying are
 * turned into a data URL, so a link to something else cannot have the whole of
 * it shipped over IPC.
 */
async function preview(dir, target) {
  if (typeof dir !== "string" || typeof target !== "string" || !target) {
    return { ok: false, error: "Invalid path" }
  }
  const full = await resolveTarget(dir, target)
  if (!full) return { ok: false, error: "Path is outside the project" }
  const mime = MEDIA_MIME[path.extname(full).toLowerCase()]
  if (!mime) return { ok: false, error: "This file has no preview" }
  let stat
  try {
    stat = await fs.stat(full)
  } catch {
    return { ok: false, error: "File not found" }
  }
  if (!stat.isFile()) return { ok: false, error: "Not a file" }
  if (stat.size > MAX_MEDIA_BYTES) return { ok: false, error: "Too large to preview here" }
  return mediaDataUrl(full, stat, mime)
}

/**
 * A path with a leading `~` taken from this machine's home directory.
 *
 * A reply that names an artifact writes `~/.local/share/opencode/artifacts/…`
 * often enough that requiring the spelled-out `/home/laci` is a papercut. Home
 * is a fact about the main process, not about the renderer or the page, so it is
 * resolved here and nowhere else; `~user` is left alone, since that would need a
 * passwd lookup and nobody writes it.
 */
function expandHome(value) {
  if (value === "~") return os.homedir()
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2))
  return value
}

/**
 * An image named by an absolute path, as a data URL the renderer can show.
 *
 * A reply's markdown points at files the thread does not own — the artifacts
 * tree sits outside every project — and the page cannot fetch them: it is served
 * over loopback HTTP, so `/home/laci/...` is a path on the app's own origin and
 * the static server answers it with the app shell, which is not an image. The
 * bytes travel through here instead, base64-encoded, which is the same shape an
 * attachment from a tool call arrives in.
 *
 * Unlike `read`, this is not scoped to a project, because the file being outside
 * one is the whole point. It is narrowed instead to what an image can be — a
 * known extension, a regular file, and a size a message can carry — so that a
 * reply pointing at some other file cannot have it turned into a data URL.
 */
async function image(absolute) {
  if (typeof absolute !== "string") return { ok: false, error: "Invalid path" }
  const file = expandHome(absolute)
  if (!path.isAbsolute(file)) return { ok: false, error: "Invalid path" }
  const mime = IMAGE_MIME[path.extname(file).toLowerCase()]
  if (!mime) return { ok: false, error: "Not an image" }
  let stat
  try {
    stat = await fs.stat(file)
  } catch {
    return { ok: false, error: "File not found" }
  }
  if (!stat.isFile()) return { ok: false, error: "Not a file" }
  if (stat.size > MAX_IMAGE_BYTES) return { ok: false, error: "Image is too large" }
  return mediaDataUrl(file, stat, mime)
}

module.exports = { list, read, preview, image, openTarget, MAX_FILE_BYTES, MAX_IMAGE_BYTES, MAX_MEDIA_BYTES }
