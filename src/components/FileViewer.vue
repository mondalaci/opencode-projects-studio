<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { FileDiff, RefreshCw } from "lucide-vue-next"
import EditorHeader from "./EditorHeader.vue"
import AppTooltip from "./AppTooltip.vue"
import Markdown from "./Markdown.vue"
import Spinner from "./Spinner.vue"
import { openImage } from "@/stores/lightbox"
import { useFileViewer } from "@/stores/fileViewer"
import { useGit, type GitRow } from "@/stores/git"
import { formatBytes } from "@/utils/file"
import { highlightLines, languageForPath } from "@/utils/highlight"

/**
 * Read-only file view.
 *
 * Opened from a link in a conversation — an artifact a reply wrote, a path in
 * the project — and from the file search (Ctrl+P) for files that have nothing to
 * diff. It is a glance, not an editor: long files are cut off rather than paged
 * in, and the line count is capped so a big file cannot lock up the renderer.
 *
 * A markdown file is drawn as the document it is rather than as its source: a
 * plan linked from a reply is meant to be read, and its headings, lists and
 * links are the shape of it. A picture, a sound or a video is drawn as itself —
 * a reply links the TTS samples it made, and a player is what the click asked
 * for. Every other file keeps the numbered-line grid.
 */
const viewer = useFileViewer()
const git = useGit()
const view = viewer.view

/** Lines past this are not rendered; the DOM cost dwarfs their usefulness. */
const MAX_RENDERED_LINES = 4000

const text = computed(() => view.value?.text ?? "")
const allLines = computed(() => (text.value ? text.value.split("\n") : []))
const shownLines = computed(() => allLines.value.slice(0, MAX_RENDERED_LINES))

/** A markdown file, whose text is drawn as a document instead of as source. */
const isDocument = computed(() => /\.(md|markdown)$/i.test(view.value?.path ?? ""))

/** The directory the open document sits in, for the pictures it names relative to itself. */
const documentDir = computed(() => {
  const absolute = view.value?.absolute
  if (!absolute) return undefined
  const cut = Math.max(absolute.lastIndexOf("/"), absolute.lastIndexOf("\\"))
  if (cut < 0) return undefined
  return cut === 0 ? absolute.slice(0, 1) : absolute.slice(0, cut)
})

/** The file's own name, for an image's alt text. */
const name = computed(() => view.value?.path.split(/[\\/]/).pop() ?? "")

/**
 * Highlighted HTML per line, or null when the language is unknown or the file is
 * too large — in which case the lines render as plain text.
 */
const highlighted = computed<string[] | null>(() => {
  if (view.value?.binary || !text.value) return null
  const language = languageForPath(view.value?.path ?? "")
  if (!language) return null
  const lines = highlightLines(shownLines.value.join("\n"), language)
  return lines && lines.length === shownLines.value.length ? lines : null
})

/** The fragment for one line, or null to render it as text. */
function lineHtml(index: number): string | null {
  return highlighted.value?.[index] ?? null
}
const hiddenLines = computed(() => Math.max(0, allLines.value.length - shownLines.value.length))

/** The change row for this file, if it has uncommitted changes. */
const changed = computed<GitRow | null>(() => {
  const path = view.value?.path
  if (!path) return null
  return (
    git.changeRows.value.find((row) => git.projectPath(row) === path) ??
    git.stagedRows.value.find((row) => git.projectPath(row) === path) ??
    null
  )
})

function close() {
  viewer.close()
}

/** An image preview opens enlarged, as an image in the thread does. */
function enlarge() {
  const preview = view.value?.preview
  if (preview?.kind === "image") openImage(preview.url, name.value)
}

/** Hand the file over to the diff viewer when there is something to compare. */
async function showDiff() {
  const row = changed.value
  if (!row) return
  close()
  await git.open(row)
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && view.value) {
    event.stopPropagation()
    close()
  }
}

// A new file starts at the top.
watch(
  () => view.value?.path,
  () => {
    document.querySelector(".file-view .body")?.scrollTo({ top: 0 })
  },
)

onMounted(() => window.addEventListener("keydown", onKeydown))
onBeforeUnmount(() => window.removeEventListener("keydown", onKeydown))
</script>

<template>
  <div v-if="view" class="file-view editor-code">
    <EditorHeader :path="view.path" @close="close">
      <template #path-extra>
        <span v-if="view.binary" class="tag">{{ view.preview?.kind ?? "binary" }}</span>
        <span v-else class="tag">{{ allLines.length.toLocaleString() }} lines</span>
        <span v-if="view.binary && view.size" class="tag">{{ formatBytes(view.size) }}</span>
      </template>
      <template #actions>
        <AppTooltip v-if="changed" label="Show uncommitted changes">
          <button class="editor-icon" aria-label="Show uncommitted changes" @click="showDiff">
            <FileDiff :size="15" />
          </button>
        </AppTooltip>
        <AppTooltip label="Reload file">
          <button class="editor-icon" aria-label="Reload file" @click="viewer.reload()">
            <RefreshCw :size="15" />
          </button>
        </AppTooltip>
      </template>
    </EditorHeader>

    <div v-if="view.loading" class="state"><Spinner :size="18" /></div>
    <div v-else-if="view.error" class="state error">{{ view.error }}</div>

    <div v-else-if="view.preview" class="body media">
      <img
        v-if="view.preview.kind === 'image'"
        :src="view.preview.url"
        :alt="name"
        class="zoomable"
        @click="enlarge"
      />
      <audio v-else-if="view.preview.kind === 'audio'" :src="view.preview.url" controls autoplay />
      <video v-else :src="view.preview.url" controls />
    </div>

    <div v-else-if="view.binary" class="state">
      {{ view.previewError ?? "Binary file — nothing to show." }}
    </div>

    <div v-else-if="isDocument" class="body doc">
      <p v-if="view.truncated" class="notice">Showing the beginning of this file.</p>
      <Markdown :text="text" :base-dir="documentDir" />
    </div>

    <div v-else class="body">
      <p v-if="view.truncated" class="notice">Showing the beginning of this file.</p>
      <table class="grid">
        <tbody>
          <tr v-for="(line, index) in shownLines" :key="index">
            <td class="num">{{ index + 1 }}</td>
            <td class="code">
              <span v-if="lineHtml(index)" v-html="lineHtml(index)"></span><template v-else>{{ line }}</template>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="hiddenLines" class="notice">
        {{ hiddenLines.toLocaleString() }} more lines are not shown.
      </p>
    </div>
  </div>
</template>

<style scoped>
.file-view {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}
.tag {
  flex: none;
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  color: var(--text-muted);
}
.state {
  flex: 1;
  display: grid;
  place-items: center;
  color: var(--text-muted);
  font-size: 13px;
  padding: 24px;
}
.state.error {
  color: var(--danger);
}
.body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 0 24px;
}
.notice {
  margin: 0 14px 10px;
  font-size: 12px;
  color: var(--text-muted);
}
.doc {
  padding: 24px 40px 48px;
}
.doc > .markdown {
  max-width: 780px;
  margin: 0 auto;
}

/* A picture, a sound or a video sits in the middle of the pane, at the size the
   pane allows, rather than along its top edge as a line grid does. */
.media {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.media img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: var(--radius);
  border: 1px solid var(--border);
}
.media img.zoomable {
  cursor: zoom-in;
}
.media audio {
  width: min(560px, 100%);
}
.media video {
  max-width: 100%;
  max-height: 100%;
  border-radius: var(--radius);
  border: 1px solid var(--border);
}
table.grid {
  border-collapse: collapse;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
  min-width: 100%;
}
table.grid td {
  padding: 0 8px 0 4px;
  white-space: pre;
  vertical-align: top;
  border: none;
}
td.num {
  width: 52px;
  padding-right: 10px;
  text-align: right;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  user-select: none;
  background: var(--bg);
  border-right: 1px solid var(--border);
}
td.code {
  color: var(--text);
}
</style>
