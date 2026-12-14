/**
 * Git plumbing used by the Electron main process.
 *
 * Everything here shells out to the user's `git`, so the app reports exactly
 * what the repository says (including the user's global config: ignore rules,
 * diff settings, renames, submodules) instead of reimplementing git in JS.
 */
const fs = require("node:fs/promises")
const path = require("node:path")
const { execFile } = require("node:child_process")

/** Cap on how much of a patch is shipped to the renderer. */
const MAX_PATCH_BYTES = 2 * 1024 * 1024
/**
 * Cap on each side of a whole-file diff. Past this the viewer falls back to
 * showing only the hunks, rather than shipping a file nobody will read.
 */
const MAX_SIDE_BYTES = 400 * 1024
const MAX_SIDE_LINES = 6000

/** Run `git` and resolve with the outcome instead of throwing on a non-zero exit. */
function git(args, { cwd, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        const missing = Boolean(error && error.code === "ENOENT")
        resolve({
          ok: !error,
          missing,
          code: error && typeof error.code === "number" ? error.code : error ? 1 : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        })
      },
    )
  })
}

/** Resolve the repository that contains `dir`, if any. */
async function repoInfo(dir) {
  if (typeof dir !== "string" || !dir.trim()) return { isRepo: false, reason: "no directory" }

  const inside = await git(["-C", dir, "rev-parse", "--is-inside-work-tree"])
  if (inside.missing) return { isRepo: false, reason: "git-not-installed" }
  if (!inside.ok || inside.stdout.trim() !== "true") return { isRepo: false, reason: "not-a-repository" }

  const [top, branch, head] = await Promise.all([
    git(["-C", dir, "rev-parse", "--show-toplevel"]),
    git(["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]),
    git(["-C", dir, "rev-parse", "--short", "HEAD"]),
  ])

  const root = top.ok && top.stdout.trim() ? top.stdout.trim() : dir
  return {
    isRepo: true,
    root,
    name: path.basename(root) || root,
    branch: branch.ok ? branch.stdout.trim() : null,
    head: head.ok ? head.stdout.trim() : null,
  }
}

/**
 * Commits on HEAD that no remote contains — i.e. what `git push` would send.
 * Reported alongside the status because the file list alone never reveals
 * committed-but-unpushed work.
 */
async function unpushed(root) {
  const remotes = await git(["-C", root, "remote"])
  if (!remotes.ok || !remotes.stdout.trim()) return { count: 0, upstream: null }

  const upstream = await git(["-C", root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
  const name = upstream.ok && upstream.stdout.trim() ? upstream.stdout.trim() : null
  const count = await git(
    ["-C", root, "rev-list", "--count", ...(name ? ["@{u}..HEAD"] : ["HEAD", "--not", "--remotes"])],
  )
  return { count: count.ok ? Number(count.stdout.trim()) || 0 : 0, upstream: name }
}

/**
 * Parse `git status --porcelain=v1 -z`.
 *
 * With `-z` a plain entry is `XY <path>` terminated by NUL; a rename or copy
 * carries the original path in the following NUL-separated field.
 */
function parsePorcelain(buffer) {
  const fields = buffer.split("\0")
  const files = []
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]
    if (!entry) continue
    const index = entry[0]
    const worktree = entry[1]
    const filePath = entry.slice(3)
    let origPath
    if (index === "R" || index === "C" || worktree === "R" || worktree === "C") {
      origPath = fields[++i] || undefined
    }
    const untracked = index === "?" && worktree === "?"
    const ignored = index === "!" && worktree === "!"
    if (ignored) continue
    files.push({
      path: filePath,
      origPath,
      index,
      worktree,
      untracked,
      staged: !untracked && index !== " " && index !== "?",
      unstaged: untracked || worktree !== " ",
    })
  }
  return files
}

/** One side of a diff, or an empty string when it does not exist. */
async function side(root, rev, relative) {
  // `rev` names a revision, or is empty for the index (`:path`).
  const res = await git(["-C", root, "show", rev ? `${rev}:${relative}` : `:${relative}`], { timeoutMs: 20_000 })
  if (!res.ok) return { text: "", absent: true }
  if (Buffer.byteLength(res.stdout, "utf8") > MAX_SIDE_BYTES) return { text: "", tooLarge: true }
  if (res.stdout.split("\n").length > MAX_SIDE_LINES) return { text: "", tooLarge: true }
  return { text: res.stdout }
}

/** The working-tree file, for the "new" side of an unstaged diff. */
async function workingFile(root, relative) {
  const full = path.resolve(root, relative)
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  if (full !== root && !full.startsWith(prefix)) return { text: "", absent: true }
  try {
    const stat = await fs.stat(full)
    if (stat.size > MAX_SIDE_BYTES) return { text: "", tooLarge: true }
    const text = await fs.readFile(full, "utf8")
    if (text.split("\n").length > MAX_SIDE_LINES) return { text: "", tooLarge: true }
    return { text }
  } catch {
    // Deleted in the working tree, or unreadable: an empty side is the truth.
    return { text: "", absent: true }
  }
}

/**
 * The full text of both sides, so the viewer can show the whole file rather than
 * just the hunks — which is what an editor's side-by-side diff does.
 */
async function sides(root, relative, scope) {
  if (scope === "staged") {
    const [old, next] = await Promise.all([side(root, "HEAD", relative), side(root, "", relative)])
    return { oldText: old.text, newText: next.text, complete: !old.tooLarge && !next.tooLarge }
  }
  if (scope === "untracked") {
    const next = await workingFile(root, relative)
    return { oldText: "", newText: next.text, complete: !next.tooLarge }
  }
  const [old, next] = await Promise.all([side(root, "", relative), workingFile(root, relative)])
  return { oldText: old.text, newText: next.text, complete: !old.tooLarge && !next.tooLarge }
}

/**
 * Working-tree status for the repository containing `dir`.
 *
 * `light` skips the unpushed count, which costs three more git invocations and
 * is not worth it when many repositories are scanned at once (see `subrepos`).
 */
async function status(dir, { light = false } = {}) {
  const repo = await repoInfo(dir)
  if (!repo.isRepo) return { ...repo, files: [], unpushed: { count: 0, upstream: null } }
  return statusAt(repo.root, { light })
}

/** Status of a directory already known to be a work-tree root. */
async function statusAt(root, { light = false } = {}) {
  const name = path.basename(root) || root
  // `--no-optional-locks` is a global git option, so it must precede the
  // subcommand; putting it after `status` makes git reject the whole command.
  const [res, up, branch, head] = await Promise.all([
    git(
      ["-C", root, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { timeoutMs: 30_000 },
    ),
    light ? { count: 0, upstream: null } : unpushed(root),
    git(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"]),
    git(["-C", root, "rev-parse", "--short", "HEAD"]),
  ])
  const info = {
    isRepo: true,
    root,
    name,
    branch: branch.ok ? branch.stdout.trim() : null,
    head: head.ok ? head.stdout.trim() : null,
  }
  if (!res.ok) return { ...info, files: [], unpushed: up, error: res.stderr.trim() || "git status failed" }
  return { ...info, files: parsePorcelain(res.stdout), unpushed: up }
}

/** How many sub-repositories one scan will report on. */
const MAX_SUBREPOS = 40

/**
 * The immediate child directories of `dir` that are work-tree roots of their
 * own.
 *
 * A project folder often holds several checkouts — `~/projects/uhk` with
 * `firmware/`, `agent/` and `posts/` — and is not itself a repository. Each of
 * those is found here so the panel can report on all of them instead of saying
 * there is nothing to show.
 *
 * The `.git` probe is what keeps this cheap: a work tree root always has one,
 * as a directory in a clone and as a file in a submodule or linked worktree, so
 * the ordinary folders around them are skipped without spawning git.
 */
async function childRepoRoots(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }

  const dirs = []
  for (const entry of entries) {
    if (entry.name === ".git") continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      dirs.push(full)
    } else if (entry.isSymbolicLink()) {
      // A checkout reached through a symlink is still a checkout.
      try {
        if ((await fs.stat(full)).isDirectory()) dirs.push(full)
      } catch {
        /* dangling link */
      }
    }
  }

  const roots = await Promise.all(
    dirs.map(async (full) => {
      try {
        await fs.stat(path.join(full, ".git"))
        return full
      } catch {
        return null
      }
    }),
  )
  return roots.filter((full) => full !== null).slice(0, MAX_SUBREPOS)
}

/**
 * The uncommitted work of the repositories directly under a project folder that
 * is not itself a repository.
 *
 * Inside a repository this reports `isRepo: true` and no repos: that folder's
 * own status is the whole answer, and grouping would only duplicate it.
 */
async function subrepos(dir) {
  if (typeof dir !== "string" || !dir.trim()) return { isRepo: false, reason: "no directory", repos: [] }

  const info = await repoInfo(dir)
  if (info.isRepo) return { isRepo: true, repos: [] }

  const roots = await childRepoRoots(dir)
  const results = await Promise.all(roots.map((root) => statusAt(root, { light: true })))
  const repos = results
    .filter((result) => result.isRepo)
    .map((result) => ({
      dir: result.root,
      name: result.name,
      root: result.root,
      branch: result.branch ?? null,
      head: result.head ?? null,
      files: result.files,
      error: result.error,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))

  return { isRepo: false, reason: info.reason, repos }
}

/** Resolve a repo-relative path and refuse anything outside the repository. */
function resolveInside(root, relative) {
  if (typeof relative !== "string" || !relative || path.isAbsolute(relative)) return null
  const full = path.resolve(root, relative)
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  if (full !== root && !full.startsWith(prefix)) return null
  return full
}

/**
 * Unified patch for one file.
 *
 * `scope` selects what the patch is measured against: `staged` compares the
 * index to HEAD, `worktree` compares the working tree to the index, and
 * `untracked` renders the whole file as an addition.
 */
async function diff(dir, { path: relative, scope = "worktree" } = {}) {
  const repo = await repoInfo(dir)
  if (!repo.isRepo) return { ok: false, error: "Not a git repository", files: [] }
  const full = resolveInside(repo.root, relative)
  if (!full) return { ok: false, error: "Invalid path" }

  const flags = ["--no-color", "--no-ext-diff", "--unified=3"]
  let args
  if (scope === "untracked") {
    // `git diff --no-index` against /dev/null renders a new file as all-added
    // and exits 1 when the two sides differ.
    args = ["-C", repo.root, "diff", ...flags, "--no-index", "--", process.platform === "win32" ? "NUL" : "/dev/null", relative]
  } else if (scope === "staged") {
    args = ["-C", repo.root, "diff", "--cached", ...flags, "--", relative]
  } else {
    args = ["-C", repo.root, "diff", ...flags, "--", relative]
  }

  const res = await git(args, { timeoutMs: 30_000 })
  if (!res.ok && res.code !== 1) return { ok: false, error: res.stderr.trim() || "git diff failed" }

  let patch = res.stdout
  let truncated = false
  if (Buffer.byteLength(patch, "utf8") > MAX_PATCH_BYTES) {
    patch = Buffer.from(patch, "utf8").subarray(0, MAX_PATCH_BYTES).toString("utf8")
    // Drop a dangling final line so the renderer never sees half a row.
    patch = patch.slice(0, patch.lastIndexOf("\n") + 1)
    truncated = true
  }

  // `Binary files … differ` is the reliable signal. The `GIT binary patch` marker
  // (only emitted with `--binary`, which is not used here) is matched as a whole
  // line: as a substring it would also match a file whose *content* contains it,
  // and every content line is prefixed with +, - or a space.
  const binary = /^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch)
  // Both sides are read as well, so the viewer can render the whole file with the
  // changes marked inside it. Binary files and oversized sides skip them.
  let oldText
  let newText
  let complete = false
  if (!binary) {
    const both = await sides(repo.root, relative, scope)
    if (both.complete) {
      oldText = both.oldText
      newText = both.newText
      complete = true
    }
  }
  return { ok: true, patch, binary, truncated, root: repo.root, oldText, newText, complete }
}

/** Stage one path (works for additions, modifications and deletions). */
async function stage(dir, relative) {
  const repo = await repoInfo(dir)
  if (!repo.isRepo) return { ok: false, error: "Not a git repository" }
  if (!resolveInside(repo.root, relative)) return { ok: false, error: "Invalid path" }
  const res = await git(["-C", repo.root, "add", "-A", "--", relative])
  return res.ok ? { ok: true } : { ok: false, error: res.stderr.trim() || "git add failed" }
}

/** Unstage one path, leaving the working tree untouched. */
async function unstage(dir, relative) {
  const repo = await repoInfo(dir)
  if (!repo.isRepo) return { ok: false, error: "Not a git repository" }
  if (!resolveInside(repo.root, relative)) return { ok: false, error: "Invalid path" }
  const res = await git(["-C", repo.root, "restore", "--staged", "--", relative])
  if (res.ok) return { ok: true }
  // Older git (< 2.23) has no `restore`.
  const fallback = await git(["-C", repo.root, "reset", "-q", "HEAD", "--", relative])
  return fallback.ok ? { ok: true } : { ok: false, error: fallback.stderr.trim() || "git reset failed" }
}

module.exports = { git, repoInfo, status, subrepos, diff, stage, unstage }
