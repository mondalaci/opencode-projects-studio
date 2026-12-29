<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { CircleAlert, Folder, Globe, Info, Search, X } from "lucide-vue-next"
import { searchContent, searchHealth, listAllSessions, listSessionsPage } from "@/api/search"
import { sessionDirectory } from "@/api/types"
import { useApp } from "@/stores/app"
import { closeSearch, searchFocusRequest, searchScope, toggleSearchScope } from "@/stores/search"
import { openFind } from "@/stores/find"
import { relativeTime } from "@/utils/format"
import Spinner from "./Spinner.vue"

const app = useApp()
const client = app.connection.client
const directory = app.server.directory
const privateProjects = app.privateProjects

/** Unified result row, whether it came from content search or title search. */
interface Hit {
  id: string
  title: string
  updated?: number
  snippet?: string
  /** The project the conversation lives in, shown when the search spans all of them. */
  directory?: string
  /**
   * The row is a nearest neighbour of the query rather than a match: no
   * indexed word occurred, so the list is "closest by meaning".
   */
  approximate?: boolean
  /** Matching messages the lexical retriever found, and its best BM25 score. */
  lexicalCount?: number
  bm25?: number
  /** The conversation's messages among the nearest neighbours, and their distance. */
  vectorCount?: number
  distance?: number
  /** The fused rank score (or the single retriever's score). */
  score?: number
}

/**
 * The scope the search actually runs in.
 *
 * "Project" needs a project to point at; with none open (the server has no
 * directory) there is nothing to narrow to, so the search covers everything
 * rather than pretending to be scoped.
 */
const scope = computed(() => (searchScope.value === "project" && directory.value ? "project" : "all"))

/** The directory to narrow to, or `undefined` when the search covers every project. */
function scopedDirectory(): string | undefined {
  return scope.value === "project" ? directory.value || undefined : undefined
}

/**
 * The private project whose conversations this search may include.
 *
 * Only the open project can be private here: its history is found from itself
 * and from nowhere else. A search in any other project — or with no project
 * open — names nothing, so the service's private projects stay out.
 */
const includePrivate = computed(() => (privateProjects.isPrivate(directory.value) ? directory.value : undefined))

/** Whether a hit belongs in this answer: private projects only when they are the open one. */
function visibleHit(hit: { directory?: string }): boolean {
  return privateProjects.visible(hit.directory)
}

/** The project's display name for a result row. */
function projectLabel(path: string | undefined): string {
  return app.projects.displayName(path)
}

/**
 * The evidence a result rests on, as one tag per retriever: how many messages
 * it matched and with what score. Shown under the row so a ranking can be read
 * rather than guessed at — an exact identifier and a shared subject look alike
 * in a title, but not in these numbers. Each retriever has its own colour, the
 * same ones the header uses for the mode: amber for the words, blue for the
 * embeddings, green for their agreement.
 */
type EvidenceTag = { kind: "lex" | "vec" | "fused"; text: string; title: string; opacity: number }
type EvidenceSpan = { min: number; max: number }

/** The range a retriever's metric covers among the rows on screen. */
function spanOf(values: number[]): EvidenceSpan | null {
  if (values.length === 0) return null
  return { min: Math.min(...values), max: Math.max(...values) }
}

/**
 * Where a value sits in its retriever's span, 1 for the strongest. Scores mean
 * nothing across queries — a BM25 of −3 can be the best match of a weak answer
 * — so relevance is read inside the answer instead: the pill dims toward the
 * tail of its own list rather than claiming an absolute percentage.
 */
function strength(span: EvidenceSpan | null, value: number, better: "lower" | "higher"): number {
  if (!span || span.max === span.min) return 1
  const t = (value - span.min) / (span.max - span.min)
  return better === "higher" ? t : 1 - t
}

/** A pill never fades below this, so the weakest still reads. */
const DIMMEST = 0.45
const fade = (value: number) => DIMMEST + (1 - DIMMEST) * value

const query = ref("")
const hits = ref<Hit[]>([])
const loading = ref(false)
/** Which backend answered the last (or an initial probe) search. */
const mode = ref<"unknown" | "hybrid" | "content" | "fallback">("unknown")
/** How much of the corpus has a vector, as the last answer reported it. */
const vector = ref<{ ready: boolean; indexed: number; pending: number } | null>(null)
/** Total conversations known to the search service. */
const total = ref<number | null>(null)
/** When true, the list shows every conversation instead of search results. */
const all = ref(false)
/** True when the rows are nearest neighbours of the query rather than matches. */
const approximate = ref(false)
/** A retry of the service probe is in flight. */
const probing = ref(false)
const inputEl = ref<HTMLInputElement | null>(null)
const resultsEl = ref<HTMLElement | null>(null)
const rootEl = ref<HTMLElement | null>(null)
/** Index of the keyboard-highlighted result, or -1. */
const navIndex = ref(-1)

/**
 * The tags for every row of the current answer, keyed by session. The spans are
 * taken over the whole list, which is what lets the last row's pill be fainter
 * than the first one's.
 */
const evidenceByID = computed(() => {
  const spans = {
    lex: spanOf(hits.value.flatMap((hit) => (hit.bm25 === undefined ? [] : [hit.bm25]))),
    vec: spanOf(hits.value.flatMap((hit) => (hit.distance === undefined ? [] : [hit.distance]))),
    fused: spanOf(hits.value.flatMap((hit) => (hit.score === undefined ? [] : [hit.score]))),
  }

  const map = new Map<string, EvidenceTag[]>()
  for (const hit of hits.value) {
    const tags: EvidenceTag[] = []
    if (hit.bm25 !== undefined) {
      const n = hit.lexicalCount ?? 1
      tags.push({
        kind: "lex",
        text: `lex ${n} · ${hit.bm25.toFixed(2)}`,
        title: `Lexical (FTS5/BM25): ${n} matching message${n === 1 ? "" : "s"} in this conversation; best BM25 ${hit.bm25.toFixed(3)} — negative, closer to zero is better`,
        opacity: fade(strength(spans.lex, hit.bm25, "lower")),
      })
    }
    if (hit.distance !== undefined) {
      const n = hit.vectorCount ?? 1
      tags.push({
        kind: "vec",
        text: `vec ${n} · ${hit.distance.toFixed(3)}`,
        title: `Embedding (bge-small): ${n} of the nearest messages in this conversation; distance ${hit.distance.toFixed(4)} — lower is closer`,
        opacity: fade(strength(spans.vec, hit.distance, "lower")),
      })
    }
    if (mode.value === "hybrid" && hit.score !== undefined && (hit.bm25 !== undefined || hit.distance !== undefined)) {
      tags.push({
        kind: "fused",
        text: `fused ${hit.score.toFixed(4)}`,
        title: "Reciprocal rank fusion of the two rankings — higher is better",
        opacity: fade(strength(spans.fused, hit.score, "higher")),
      })
    }
    map.set(hit.id, tags)
  }
  return map
})

/** The tags for one result; empty for rows that carry no scores. */
function evidenceOf(hit: Hit): EvidenceTag[] {
  return evidenceByID.value.get(hit.id) ?? []
}

let debounce: ReturnType<typeof setTimeout> | null = null
/** Guards against out-of-order responses from rapid typing. */
let requestSeq = 0

/** Newest first, as the sidebar orders conversations; a hit without a time goes last. */
function byRecency(list: Hit[]): Hit[] {
  return list.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
}

function titleHits(list: Awaited<ReturnType<typeof app.sessions.query>>): Hit[] {
  return byRecency(
    list.map((session) => ({
      id: session.id,
      title: session.title || "Untitled",
      updated: session.time?.updated ?? session.time?.created,
      directory: sessionDirectory(session),
    })),
  )
}

/** How many conversations the service holds for the current scope. */
async function scopedTotal(): Promise<number | null> {
  try {
    return (await listSessionsPage(0, 1, 5000, scopedDirectory(), includePrivate.value)).total
  } catch {
    return null
  }
}

/** The conversations shown before anything is typed. */
async function recent(active: typeof client.value): Promise<Hit[]> {
  if (scope.value === "project") {
    return active ? titleHits(await app.sessions.query(active, { directory: directory.value, limit: 100 })) : []
  }
  // Every project's newest conversations, straight from the service when it is
  // up — the same list "List all" pages through.
  try {
    const page = await listSessionsPage(0, 100, 5000, undefined, includePrivate.value)
    return byRecency(
      page.results
        .filter((hit) => visibleHit(hit))
        .map((hit) => ({
          id: hit.sessionID,
          title: hit.title || "Untitled",
          updated: hit.updated,
          directory: hit.directory,
        })),
    )
  } catch {
    if (!active) return []
    const sessions = await app.sessions.query(active, { limit: 100 })
    return titleHits(sessions.filter((session) => visibleHit({ directory: sessionDirectory(session) })))
  }
}

/** Show one content-search answer and record which retriever produced it. */
function applyAnswer(answer: Awaited<ReturnType<typeof searchContent>>) {
  // An approximate answer is ordered by meaning, and that order is the only
  // thing that makes the list useful; a real answer is a set of matches the
  // reader expects newest first, like the sidebar's list.
  const list = answer.results
    .filter((hit) => visibleHit(hit))
    .map((hit) => ({
      id: hit.sessionID,
      title: hit.title || "Untitled",
      updated: hit.updated,
      snippet: hit.snippet,
      directory: hit.directory,
      approximate: answer.approximate,
      lexicalCount: hit.lexicalCount,
      bm25: hit.bm25,
      vectorCount: hit.vectorCount,
      distance: hit.distance,
      score: hit.score,
    }))
  hits.value = answer.approximate ? list : byRecency(list)
  approximate.value = Boolean(answer.approximate)
  // The service says which retriever ran: a hybrid request that lost its
  // vectors reports "keyword", and the header says so rather than lying.
  mode.value = answer.mode === "hybrid" ? "hybrid" : "content"
  vector.value = answer.vector ?? null
}

async function run(raw: string) {
  const active = client.value
  const search = raw.trim()
  const seq = ++requestSeq
  all.value = false
  loading.value = true
  try {
    if (!search) {
      approximate.value = false
      const list = await recent(active)
      if (seq !== requestSeq) return
      hits.value = list
    } else {
      let answered = false
      try {
        const answer = await searchContent(search, 30, scopedDirectory(), "hybrid", includePrivate.value)
        if (seq !== requestSeq) return
        applyAnswer(answer)
        answered = true
      } catch {
        // One timed-out request does not prove the service is offline: the
        // embedding worker can be mid-batch while the index itself is healthy.
        // Ask the health endpoint before deciding, and retry the query once if
        // the service answers.
        const health = await searchHealth()
        if (seq !== requestSeq) return
        if (health) {
          mode.value = health.vector?.ready ? "hybrid" : "content"
          vector.value = health.vector ?? null
          try {
            const answer = await searchContent(search, 30, scopedDirectory(), "hybrid", includePrivate.value)
            if (seq !== requestSeq) return
            applyAnswer(answer)
            answered = true
          } catch {
            /* the retry failed too; fall back to title search below */
          }
        }
      }
      if (!answered) {
        if (seq !== requestSeq) return
        // Service offline: fall back to server title search below.
        mode.value = "fallback"
        approximate.value = false
        const list = active
          ? await app.sessions.query(active, { directory: scopedDirectory(), search, limit: 100000 })
          : []
        if (seq !== requestSeq) return
        hits.value = titleHits(
          list.filter((session) => visibleHit({ directory: sessionDirectory(session) })),
        )
      }
    }
    navIndex.value = -1
    void nextTick(() => resultsEl.value?.scrollTo({ top: 0 }))
  } catch {
    if (seq === requestSeq) {
      hits.value = []
      approximate.value = false
    }
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

/** Load and display every conversation in the current scope, newest first. */
async function showAll() {
  const active = client.value
  const seq = ++requestSeq
  all.value = true
  approximate.value = false
  query.value = ""
  loading.value = true
  try {
    let list: Hit[] = []
    try {
      const page = await listAllSessions(2000, scopedDirectory(), includePrivate.value)
      const visible = page.results.filter((hit) => visibleHit(hit))
      list = byRecency(
        visible.map((hit) => ({
          id: hit.sessionID,
          title: hit.title || "Untitled",
          updated: hit.updated,
          directory: hit.directory,
        })),
      )
      total.value = page.total
      mode.value = "content"
    } catch {
      mode.value = "fallback"
      if (active) {
        const sessions = await app.sessions.query(active, { directory: scopedDirectory(), limit: 100000 })
        list = titleHits(sessions.filter((session) => visibleHit({ directory: sessionDirectory(session) })))
      }
      total.value = list.length
    }
    if (seq !== requestSeq) return
    hits.value = list
    navIndex.value = -1
    void nextTick(() => resultsEl.value?.scrollTo({ top: 0 }))
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

watch(query, (value) => {
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => void run(value), 200)
})

// A scope switch re-answers the question on screen: the list the reader is
// looking at either narrows to this project or widens to every project.
watch(scope, () => {
  if (all.value) void showAll()
  else void run(query.value)
  void scopedTotal().then((count) => {
    if (count != null) total.value = count
  })
})

/**
 * Ask the service whether it is back, and re-answer whatever the offline
 * fallback had to guess at: a title match is not the question the reader asked.
 */
async function retry() {
  if (probing.value) return
  probing.value = true
  try {
    const health = await searchHealth()
    if (!health) return
    mode.value = health.vector?.ready ? "hybrid" : "content"
    vector.value = health.vector ?? null
    total.value = await scopedTotal()
    if (all.value) void showAll()
    else void run(query.value)
  } finally {
    probing.value = false
  }
}

onMounted(() => {
  inputEl.value?.focus()
  window.addEventListener("keydown", onWindowKeydown)
  void searchHealth().then(async (health) => {
    if (health) {
      // A search may already have answered while this probe was in flight; its
      // answer is fresher than the probe's guess.
      if (mode.value === "unknown") mode.value = health.vector?.ready ? "hybrid" : "content"
      vector.value = health.vector ?? null
      total.value = await scopedTotal()
    } else if (mode.value === "unknown") {
      mode.value = "fallback"
    }
  })
  void run("")
})

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onWindowKeydown)
  if (debounce) clearTimeout(debounce)
  requestSeq++
})

// Alt+F pressed while the page is already open: toggle between the open project
// and every project. If focus has left the field (after opening a result, say),
// the same press also brings it back and selects its text.
watch(searchFocusRequest, () => {
  if (directory.value) toggleSearchScope()
  if (document.activeElement === inputEl.value) return
  void nextTick(() => {
    inputEl.value?.focus()
    inputEl.value?.select()
  })
})

const heading = computed(() => {
  const base = all.value
    ? "All conversations"
    : query.value.trim()
      ? approximate.value
        ? "Closest by meaning"
        : "Results"
      : "Recent conversations"
  return all.value || scope.value === "project" ? base : `${base} · all projects`
})

const scopeTitle = computed(() => {
  if (!directory.value) return "No project is open — searching every project"
  const name = projectLabel(directory.value)
  return scope.value === "project"
    ? `Searching only ${name} — click to search every project`
    : `Searching every project — click to search only ${name}`
})

const modeLabel = computed(() =>
  mode.value === "hybrid"
    ? "Hybrid search"
    : mode.value === "content"
      ? "Content search"
      : mode.value === "fallback"
        ? "Titles only"
        : "Checking…",
)
const modeTitle = computed(() => {
  if (mode.value === "hybrid")
    return "BM25 over the message text fused with local embeddings of it — nothing leaves this machine"
  if (mode.value === "content")
    return "Matching message text with FTS5/BM25; the embedding index is still being built or is off"
  if (mode.value === "fallback")
    return "The content-search service is unreachable, so only conversation titles can be matched"
  return "Checking the local content-search service…"
})
/** The embedding backfill's progress, while there is one worth mentioning. */
const vectorNote = computed(() => {
  const state = vector.value
  if (!state?.ready || state.pending === 0) return ""
  return `${state.indexed.toLocaleString()} embedded, ${state.pending.toLocaleString()} to go`
})

async function open(hit: Hit) {
  // Keep the results open: the session loads in the main pane behind the
  // sidebar, and search closes only when the user explicitly closes it.
  await app.openSessionByID(hit.id)
  await nextTick()
  // The query carries over into the conversation: the find bar opens on the
  // term that led here and jumps to its first match, so the matching message is
  // on screen instead of somewhere in a long thread. An approximate row has no
  // match to land on — the term is there precisely because nothing contains
  // it — so it opens the conversation alone.
  const term = query.value.trim()
  if (term && !hit.approximate) {
    openFind(term)
    return
  }
  // Otherwise restore focus to the field so arrow-key navigation keeps working.
  inputEl.value?.focus()
}

function scrollNavIntoView() {
  const items = resultsEl.value?.querySelectorAll<HTMLElement>(".result")
  items?.[navIndex.value]?.scrollIntoView({ block: "nearest" })
}

function move(delta: number) {
  if (!hits.value.length) return
  // The first arrow press enters the list from whichever end it points at.
  navIndex.value =
    navIndex.value < 0
      ? delta > 0
        ? 0
        : hits.value.length - 1
      : Math.min(hits.value.length - 1, Math.max(0, navIndex.value + delta))
  void nextTick(scrollNavIntoView)
}

function onKeydown(event: KeyboardEvent) {
  switch (event.key) {
    case "Escape":
      event.preventDefault()
      closeSearch()
      break
    case "ArrowDown":
      event.preventDefault()
      move(1)
      break
    case "ArrowUp":
      event.preventDefault()
      move(-1)
      break
    case "Enter": {
      // A focused button (the scope chip, a result row, "List all") activates
      // itself on Enter; only the input's Enter opens the highlighted result.
      const active = document.activeElement
      if (active instanceof HTMLElement && active.tagName === "BUTTON") return
      event.preventDefault()
      const hit = hits.value[navIndex.value >= 0 ? navIndex.value : 0]
      if (hit) void open(hit)
      break
    }
    default:
      break
  }
}

/**
 * Keyboard navigation is bound at the window level (guarded) so arrow keys keep
 * working even after focus leaves the search subtree, e.g. after clicking a
 * result. Keys are ignored while another input/editable element holds focus.
 */
function onWindowKeydown(event: KeyboardEvent) {
  const active = document.activeElement
  const inside = active != null && rootEl.value?.contains(active)
  const onBody = active == null || active === document.body
  if (!inside && !onBody) return
  onKeydown(event)
}
</script>

<template>
  <div ref="rootEl" class="sidebar-search" role="search" aria-label="Search conversations">
    <header class="search-head">
      <div class="search-field" :title="modeTitle">
        <Search :size="15" class="search-icon" />
        <input
          ref="inputEl"
          v-model="query"
          class="search-input"
          type="search"
          placeholder="Search conversations…"
          spellcheck="false"
          autocomplete="off"
        />
        <button v-if="query" class="clear" title="Clear" @click="query = ''"><X :size="14" /></button>
      </div>
      <button class="scope" :class="scope" :title="scopeTitle" :disabled="!directory" @click="toggleSearchScope()">
        <Folder v-if="scope === 'project'" :size="13" />
        <Globe v-else :size="13" />
        <span class="scope-name">{{ scope === "project" ? projectLabel(directory) : "All" }}</span>
      </button>
      <button class="close" title="Close search (Esc)" @click="closeSearch()"><X :size="16" /></button>
    </header>

    <div class="results-head">
      <span class="mode-dot" :class="mode" :title="modeTitle"></span>
      <span class="heading">{{ heading }}</span>
      <span class="mode-label" :class="mode" :title="modeTitle">{{ modeLabel }}</span>
      <span v-if="loading" class="loading" role="status">
        <Spinner :size="11" />
        Searching…
      </span>
      <span v-else-if="hits.length" class="count">{{ hits.length }}</span>
    </div>

    <div v-if="mode === 'fallback'" class="offline" role="status">
      <CircleAlert :size="14" />
      <span class="offline-text">
        <strong>Content search is offline.</strong>
        Only conversation titles are matched, so a phrase from inside a message finds nothing.
      </span>
      <button class="offline-retry" :disabled="probing" @click="retry()">{{ probing ? "Checking…" : "Retry" }}</button>
    </div>

    <div v-if="approximate" class="approx" role="status">
      <Info :size="14" />
      <span class="approx-text">
        Nothing contains <strong>{{ query.trim() }}</strong
        >, so these are related conversations rather than matches.
      </span>
    </div>

    <div class="results-wrap">
      <div v-if="loading" class="progress" role="progressbar" aria-label="Searching conversations"><span /></div>
      <div ref="resultsEl" class="results" :aria-busy="loading">
        <div v-if="loading && !hits.length" class="skeletons" aria-hidden="true">
          <div v-for="n in 6" :key="n" class="skeleton-row">
            <span class="skeleton-line title" />
            <span class="skeleton-line sub" />
          </div>
        </div>
        <button
          v-for="(hit, index) in hits"
          :key="hit.id"
          class="result"
          :class="{ active: index === navIndex, current: hit.id === app.sessions.currentID.value }"
          @click="open(hit)"
        >
          <span class="result-line">
            <span class="result-title">{{ hit.title }}</span>
            <span class="result-time">{{ relativeTime(hit.updated) }}</span>
          </span>
          <span v-if="hit.snippet || (scope === 'all' && hit.directory)" class="result-sub">
            <span v-if="scope === 'all' && hit.directory" class="result-project" :title="hit.directory">
              <Folder :size="10" />
              {{ projectLabel(hit.directory) }}
            </span>
            <span v-if="hit.snippet" class="result-snippet">{{ hit.snippet }}</span>
          </span>
          <span v-if="evidenceOf(hit).length" class="result-meta">
            <span
              v-for="tag in evidenceOf(hit)"
              :key="tag.kind"
              class="meta-tag"
              :class="tag.kind"
              :style="{ opacity: tag.opacity }"
              :title="tag.title"
            >
              {{ tag.text }}
            </span>
          </span>
        </button>

        <p v-if="!loading && !hits.length" class="empty">
          {{
            query.trim()
              ? mode === "fallback"
                ? `No conversation titles match “${query.trim()}”, and message text is not searchable while the service is offline.`
                : `No conversations match “${query.trim()}”${scope === "project" ? " in this project" : " in any project"}.`
              : "No conversations yet."
          }}
        </p>
      </div>
    </div>

    <footer class="search-foot">
      <span class="total">{{ total == null ? "—" : `${total.toLocaleString()} conversations` }}</span>
      <span v-if="vectorNote" class="vector-note" :title="modeTitle">{{ vectorNote }}</span>
      <button class="browse" :disabled="loading || all" @click="showAll">List all</button>
    </footer>
  </div>
</template>

<style scoped>
.sidebar-search {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.search-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 10px 10px 6px;
}
.search-field {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 8px;
  height: 32px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
}
.search-field:focus-within {
  border-color: var(--accent);
}
.search-icon {
  flex: none;
  color: var(--text-muted);
}
.search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 13px;
}
.search-input::-webkit-search-cancel-button {
  display: none;
}
.clear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--text-muted);
  padding: 3px;
  border-radius: 5px;
}
.clear:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--text-muted);
  padding: 6px;
  border-radius: var(--radius-sm);
}
.close:hover {
  background: var(--bg-hover);
  color: var(--text);
}
/* The scope toggle: which projects the search covers. It names the open
   project when the search is narrowed to it, so the field says what it is
   searching rather than only that it is narrowed. */
.scope {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  max-width: 45%;
  min-width: 0;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-size: 11.5px;
  white-space: nowrap;
}
.scope-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.scope:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.scope:disabled {
  color: var(--text-faint);
  cursor: default;
}
.scope:disabled:hover {
  background: transparent;
}
.scope.all {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  color: var(--accent);
}
.results-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 2px 12px 6px;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-faint);
}
.results-head .loading,
.results-head .count {
  text-transform: none;
  letter-spacing: 0;
}
/* Progress has to be readable at a glance: the old faint "searching…" text
   was easy to miss while the index took a moment to answer. */
.results-head .loading {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--accent);
  font-weight: 500;
}
.results-head .loading .spinner {
  flex: none;
}
.results-head .heading {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mode-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-faint);
}
.mode-dot.content {
  background: var(--search-lex);
}
.mode-dot.fallback {
  background: var(--danger);
}
.mode-dot.hybrid {
  background: var(--search-fused);
}
.mode-label {
  flex: none;
  text-transform: none;
  letter-spacing: 0;
  font-size: 10.5px;
  color: var(--text-faint);
}
.mode-label.content {
  color: var(--search-lex);
}
.mode-label.fallback {
  color: var(--danger);
}
.mode-label.hybrid {
  color: var(--search-fused);
}
/* A dead service answers everything with nothing, which reads exactly like a
   question that has no answer; this says which of the two it is. */
.offline {
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0 8px 8px;
  padding: 8px 9px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  font-size: 11.5px;
  line-height: 1.35;
}
.offline > svg {
  flex: none;
  margin-top: 1px;
  color: var(--danger);
}
.offline-text {
  flex: 1;
  min-width: 0;
}
.offline-text strong {
  font-weight: 600;
  color: var(--danger);
}
.offline-retry {
  flex: none;
  align-self: center;
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
}
.offline-retry:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 22%, transparent);
}
.offline-retry:disabled {
  opacity: 0.6;
  cursor: default;
}
/* A list that is the embedding's nearest neighbours, not matches: one line
   says so, so unrelated snippets cannot read as answers. */
.approx {
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 0 8px 8px;
  padding: 8px 9px;
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--text-muted);
}
.approx > svg {
  flex: none;
  margin-top: 1px;
  color: var(--accent);
}
.approx-text strong {
  font-weight: 600;
  color: var(--text);
}
.results-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* An indeterminate line across the top of the results while an answer is in
   flight; unlike the old header text it stays visible even when the panel is
   scrolled or the previous list is still filling the area. */
.progress {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  overflow: hidden;
  z-index: 1;
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  pointer-events: none;
}
.progress > span {
  position: absolute;
  inset: 0 auto 0 0;
  width: 40%;
  border-radius: 2px;
  background: var(--accent);
  animation: search-progress 1.1s ease-in-out infinite;
}
@keyframes search-progress {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(350%);
  }
}
.results {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 8px 12px;
}
/* Placeholder rows while the first answer is loading, so the empty list does
   not read as "nothing found" during the service's startup delay. */
.skeletons {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 4px;
}
.skeleton-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 9px 10px;
}
.skeleton-line {
  display: block;
  height: 10px;
  border-radius: 4px;
  background: linear-gradient(
    90deg,
    var(--bg-hover) 25%,
    color-mix(in srgb, var(--bg-hover) 55%, var(--text-faint)) 50%,
    var(--bg-hover) 75%
  );
  background-size: 200% 100%;
  animation: skeleton-shimmer 1.3s linear infinite;
}
.skeleton-line.title {
  width: 62%;
}
.skeleton-line.sub {
  width: 38%;
  height: 8px;
  opacity: 0.7;
}
@keyframes skeleton-shimmer {
  from {
    background-position: 100% 0;
  }
  to {
    background-position: -100% 0;
  }
}
.result {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  background: transparent;
  border-radius: var(--radius-sm);
  text-align: left;
}
.result:hover {
  background: var(--bg-hover);
}
.result.active {
  box-shadow: inset 0 0 0 2px var(--accent);
}
/* The open session is marked on its title, not with an outline. */
.result.current .result-title {
  color: var(--accent);
  font-weight: 600;
}
.result-line {
  display: flex;
  align-items: center;
  gap: 8px;
}
.result-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.result-time {
  flex: none;
  font-size: 10.5px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.result-sub {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
/* The project a result belongs to, shown only when the search spans projects. */
.result-project {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 45%;
  font-size: 10.5px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.result-project > svg {
  flex: none;
}
.result-snippet {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* What the ranking was made of: one pill per retriever that found the row,
   tinted with that retriever's colour — the same amber, blue and green the
   header uses — so a list can be scanned by hue before a number is read. */
.result-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 6px;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.meta-tag {
  padding: 0 5px;
  line-height: 1.6;
  border: 1px solid color-mix(in srgb, currentColor 32%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 12%, transparent);
  white-space: nowrap;
}
.meta-tag.lex {
  color: var(--search-lex);
}
.meta-tag.vec {
  color: var(--search-vec);
}
.meta-tag.fused {
  color: var(--search-fused);
}
.empty {
  text-align: center;
  color: var(--text-muted);
  font-size: 12.5px;
  padding: 28px 6px;
}
.search-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-faint);
}
.browse {
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 11.5px;
  padding: 3px 6px;
  border-radius: var(--radius-sm);
}
.vector-note {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.browse:hover:not(:disabled) {
  background: var(--bg-hover);
}
.browse:disabled {
  color: var(--text-faint);
  cursor: default;
}
</style>
