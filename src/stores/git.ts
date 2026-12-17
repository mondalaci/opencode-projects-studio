import { computed, ref } from "vue"
import type { GitDiffRequest, GitFileEntry, GitRepoInfo, GitScope, GitSubrepoInfo, GitUnpushed } from "@/api/desktop"
import { desktopBridge } from "@/api/desktop"
import { parseDiff, type ParsedDiff } from "@/utils/diff"

/** How often the working tree is re-scanned while the app is in the foreground. */
const POLL_MS = 2500

export type GitGroup = "staged" | "changes"

/** A file as it appears in one of the two panel groups. */
export interface GitRow {
  /** Repository the row belongs to; its diff is read from here. */
  dir: string
  path: string
  origPath?: string
  group: GitGroup
  /** Single-letter status shown in the row: M, A, D, R, U, … */
  status: string
  scope: GitScope
}

/** One repository under a project folder that is not itself a repository. */
export interface GitRepoGroup {
  dir: string
  name: string
  branch: string | null
  head: string | null
  staged: GitRow[]
  changes: GitRow[]
  /** Staged and changed rows together, in path order — what the panel lists. */
  rows: GitRow[]
  total: number
  error?: string
}

export interface OpenDiff {
  request: GitDiffRequest
  loading: boolean
  error: string | null
  patch: string
  parsed: ParsedDiff
  binary: boolean
  truncated: boolean
  /** Both sides' full text, so the viewer can show the whole file. */
  oldText?: string
  newText?: string
  /** Whether those texts came back complete. */
  complete: boolean
}

const EMPTY_DIFF: ParsedDiff = { meta: [], hunks: [], additions: 0, deletions: 0, binary: false, modeOnly: false }

const directory = ref<string | null>(null)
const repo = ref<GitRepoInfo>({ isRepo: false })
const files = ref<GitFileEntry[]>([])
/** The repositories under a project folder that is not itself a repository. */
const subrepos = ref<GitSubrepoInfo[]>([])
/** Committed but not yet pushed, which the file list cannot show. */
const unpushed = ref<GitUnpushed>({ count: 0, upstream: null })
const loading = ref(false)
const error = ref<string | null>(null)
const selection = ref<GitRow | null>(null)
const openDiff = ref<OpenDiff | null>(null)

const bridge = desktopBridge()
const available = ref(Boolean(bridge?.git))

let pollTimer: ReturnType<typeof setInterval> | null = null
/** Guards against an older status response overwriting a newer one. */
let statusSeq = 0
let diffSeq = 0

function rowFor(entry: GitFileEntry, group: GitGroup, dir: string): GitRow | null {
  if (group === "staged") {
    if (!entry.staged) return null
    return { dir, path: entry.path, origPath: entry.origPath, group, status: entry.index, scope: "staged" }
  }
  if (!entry.unstaged) return null
  return {
    dir,
    path: entry.path,
    origPath: entry.origPath,
    group,
    status: entry.untracked ? "U" : entry.worktree,
    scope: entry.untracked ? "untracked" : "worktree",
  }
}

const byPath = (a: GitRow, b: GitRow) => a.path.localeCompare(b.path)

/** The rows of one group in one repository, sorted by path. */
function rowsFrom(entries: GitFileEntry[], group: GitGroup, dir: string): GitRow[] {
  return entries
    .map((entry) => rowFor(entry, group, dir))
    .filter((row): row is GitRow => row !== null)
    .sort(byPath)
}

/** The repository whose status `files` holds, when the project folder is one. */
const singleDir = computed(() => repo.value.root ?? directory.value ?? "")

/**
 * The sub-repositories, each with its rows split into the two groups.
 *
 * Only repositories with something to report are kept: a project folder can
 * hold a dozen checkouts, and a group header for every clean one would bury the
 * work that needs attention.
 */
const repoGroups = computed<GitRepoGroup[]>(() =>
  subrepos.value
    .map((subrepo) => {
      const staged = rowsFrom(
        subrepo.files.filter((entry) => entry.staged),
        "staged",
        subrepo.dir,
      )
      const changes = rowsFrom(
        subrepo.files.filter((entry) => entry.unstaged),
        "changes",
        subrepo.dir,
      )
      return {
        dir: subrepo.dir,
        name: subrepo.name,
        branch: subrepo.branch ?? null,
        head: subrepo.head ?? null,
        staged,
        changes,
        // The two groups are shown as one list, so the order is by path: a
        // staging that silently moved a file to the top would read as a change
        // in the file list itself.
        rows: [...staged, ...changes].sort(byPath),
        total: staged.length + changes.length,
        error: subrepo.error,
      }
    })
    .filter((group) => group.total > 0 || group.error)
    .sort((a, b) => a.name.localeCompare(b.name)),
)

/** Files staged for the next commit, in the repository or across the sub-repositories. */
const stagedRows = computed<GitRow[]>(() =>
  repo.value.isRepo
    ? rowsFrom(
        files.value.filter((entry) => entry.staged),
        "staged",
        singleDir.value,
      )
    : repoGroups.value.flatMap((group) => group.staged),
)

/** Files with worktree changes, including untracked files. */
const changeRows = computed<GitRow[]>(() =>
  repo.value.isRepo
    ? rowsFrom(
        files.value.filter((entry) => entry.unstaged),
        "changes",
        singleDir.value,
      )
    : repoGroups.value.flatMap((group) => group.changes),
)

const total = computed(() => stagedRows.value.length + changeRows.value.length)

/**
 * Every changed file, in the order the panel lists them: staged above changed in
 * a single repository, or one repository after another when the project groups
 * sub-repositories. Ctrl+↑/↓ walks this list while a diff is open.
 */
const orderedRows = computed<GitRow[]>(() =>
  multi.value ? repoGroups.value.flatMap((group) => group.rows) : [...stagedRows.value, ...changeRows.value],
)

/** True while the app has a usable git bridge and a repository to report on. */
const active = computed(() => available.value && repo.value.isRepo)

/** How many repositories sit directly under the project folder. */
const subrepoCount = computed(() => subrepos.value.length)

/**
 * True when the panel is showing a project folder that is not a repository but
 * holds repositories of its own, grouped per repository.
 */
const multi = computed(() => available.value && !repo.value.isRepo && subrepoCount.value > 0)

export function useGit() {
  /**
   * Read the working-tree status for a directory.
   *
   * `silent` is used by the background poll: it keeps the header spinner for
   * user-initiated refreshes instead of flashing it every few seconds.
   */
  async function refresh(dir?: string | null, opts: { silent?: boolean } = {}) {
    const target = dir ?? directory.value
    if (!target) return
    directory.value = target
    const git = bridge?.git
    if (!git) {
      available.value = false
      repo.value = { isRepo: false, reason: "no directory" }
      files.value = []
      unpushed.value = { count: 0, upstream: null }
      return
    }

    const seq = ++statusSeq
    if (!opts.silent) loading.value = true
    try {
      const result = await git.status(target)
      if (seq !== statusSeq) return
      repo.value = {
        isRepo: Boolean(result.isRepo),
        reason: result.reason,
        root: result.root,
        name: result.name,
        branch: result.branch,
        head: result.head,
      }
      files.value = Array.isArray(result.files) ? result.files : []
      unpushed.value = result.unpushed ?? { count: 0, upstream: null }
      error.value = result.error ?? null

      // A project folder that is not a repository is often a home for several
      // checkouts; report each of those instead of an empty panel.
      if (!repo.value.isRepo && git.subrepos) {
        try {
          const grouped = await git.subrepos(target)
          if (seq !== statusSeq) return
          subrepos.value = Array.isArray(grouped?.repos) ? grouped.repos : []
        } catch {
          if (seq === statusSeq) subrepos.value = []
        }
      } else {
        subrepos.value = []
      }
      reconcileSelection()
    } catch (err) {
      if (seq === statusSeq) error.value = err instanceof Error ? err.message : String(err)
    } finally {
      if (!opts.silent && seq === statusSeq) loading.value = false
    }
  }

  /**
   * Keep the open diff honest as the working tree changes:
   * - same group: re-read the patch so the view stays live;
   * - the file moved group (staged here, changed there): follow it, which is
   *   what an editor does when you stage the file you are looking at;
   * - the change is gone: close the diff rather than show stale text.
   *
   * A row is identified by its repository and path, since the same path can be
   * dirty in two sub-repositories at once.
   */
  function reconcileSelection() {
    const selected = selection.value
    if (!selected) return
    const find = (rows: GitRow[]) => rows.find((row) => row.dir === selected.dir && row.path === selected.path)
    const staged = find(stagedRows.value)
    const changed = find(changeRows.value)
    const same = selected.group === "staged" ? staged : changed
    if (same) {
      void loadDiff(selected, { silent: true })
      return
    }
    const moved = selected.group === "staged" ? changed : staged
    if (moved) {
      void open(moved)
      return
    }
    closeDiff()
  }

  /** Switch the panel to another repository and refresh immediately. */
  async function setDirectory(dir: string | null) {
    if (directory.value === dir) return
    closeDiff()
    selection.value = null
    files.value = []
    subrepos.value = []
    repo.value = { isRepo: false }
    unpushed.value = { count: 0, upstream: null }
    directory.value = dir
    if (dir) await refresh(dir)
  }

  async function loadDiff(row: GitRow, opts: { silent?: boolean } = {}) {
    const git = bridge?.git
    if (!row.dir || !git) return

    const request: GitDiffRequest = { dir: row.dir, path: row.path, scope: row.scope }
    const seq = ++diffSeq
    // A silent re-read (the periodic refresh of an already-open diff) must not
    // flip the view into its loading state, or the diff would blank out on every
    // poll; the new patch simply replaces the old one when it arrives.
    if (!opts.silent) {
      openDiff.value = {
        request,
        loading: true,
        error: null,
        patch: "",
        parsed: EMPTY_DIFF,
        binary: false,
        truncated: false,
        complete: false,
      }
    }

    try {
      const result = await git.diff(request)
      if (seq !== diffSeq) return
      const patch = result.patch ?? ""
      openDiff.value = {
        request,
        loading: false,
        error: result.ok ? null : result.error ?? "Could not read the diff",
        patch,
        parsed: result.ok ? parseDiff(patch) : EMPTY_DIFF,
        binary: Boolean(result.binary),
        truncated: Boolean(result.truncated),
        oldText: result.oldText,
        newText: result.newText,
        complete: Boolean(result.complete),
      }
    } catch (err) {
      if (seq !== diffSeq) return
      openDiff.value = {
        request,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
        patch: "",
        parsed: EMPTY_DIFF,
        binary: false,
        truncated: false,
        complete: false,
      }
    }
  }

  /** Open the diff for a row, reusing the view when the same row is clicked. */
  async function open(row: GitRow) {
    const same =
      selection.value?.dir === row.dir && selection.value?.path === row.path && selection.value?.scope === row.scope
    selection.value = row
    if (same && openDiff.value && !openDiff.value.loading) return
    await loadDiff(row)
  }

  function closeDiff() {
    selection.value = null
    openDiff.value = null
    diffSeq++
  }

  /**
   * Open the next (`+1`) or previous (`-1`) changed file in the panel's order,
   * wrapping around at either end.
   */
  async function cycleDiff(delta: 1 | -1) {
    const list = orderedRows.value
    if (!list.length) return
    const selected = selection.value
    const index = selected
      ? list.findIndex(
          (row) =>
            row.dir === selected.dir &&
            row.path === selected.path &&
            row.scope === selected.scope,
        )
      : -1
    if (index === -1) {
      await open(list[0])
      return
    }
    const target = list[(index + delta + list.length) % list.length]
    if (target === list[index]) return
    await open(target)
  }

  /** Re-read the open patch (used by the viewer's refresh action). */
  async function reloadDiff() {
    const selected = selection.value
    if (selected) await loadDiff(selected)
  }

  async function stage(row: GitRow) {
    if (!row.dir || !bridge?.git) return
    const result = await bridge.git.stage({ dir: row.dir, path: row.path })
    if (!result.ok) error.value = result.error ?? "git add failed"
    await refresh(directory.value)
  }

  async function unstage(row: GitRow) {
    if (!row.dir || !bridge?.git) return
    const result = await bridge.git.unstage({ dir: row.dir, path: row.path })
    if (!result.ok) error.value = result.error ?? "git reset failed"
    await refresh(directory.value)
  }

  function startPolling(dir: string) {
    stopPolling()
    pollTimer = setInterval(() => {
      // No point scanning while the window is hidden; the next visible tick
      // picks up whatever changed in the meantime.
      if (document.hidden) return
      void refresh(dir, { silent: true })
    }, POLL_MS)
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
  }

  function reset() {
    stopPolling()
    directory.value = null
    repo.value = { isRepo: false }
    files.value = []
    subrepos.value = []
    unpushed.value = { count: 0, upstream: null }
    error.value = null
    closeDiff()
  }

  /**
   * A row's path relative to the project folder — how the rest of the app names
   * files. A repository may sit below the project folder, where the
   * repository-relative path alone would not find the file.
   */
  function projectPath(row: GitRow): string {
    const base = directory.value?.replace(/\\/g, "/")
    const dir = row.dir.replace(/\\/g, "/")
    if (!base) return row.path
    const prefix = base.endsWith("/") ? base : `${base}/`
    if (!dir.startsWith(prefix)) return row.path
    return `${dir.slice(prefix.length)}/${row.path}`
  }

  return {
    available,
    active,
    directory,
    repo,
    files,
    subrepos,
    repoGroups,
    multi,
    subrepoCount,
    unpushed,
    stagedRows,
    changeRows,
    total,
    loading,
    error,
    selection,
    openDiff,
    refresh,
    setDirectory,
    open,
    cycleDiff,
    closeDiff,
    reloadDiff,
    stage,
    unstage,
    projectPath,
    startPolling,
    stopPolling,
    reset,
  }
}
