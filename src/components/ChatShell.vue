<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { X, ArrowDownToLine, CircleAlert, Check, Hash, Moon, MessageSquareText, Rows3, Settings, Sparkles, Sun } from "lucide-vue-next"
import { desktopBridge, type StudioHandoffResult } from "@/api/desktop"
import type { AssistantMessage } from "@/api/types"
import Sidebar from "./Sidebar.vue"
import SourceControl from "./SourceControl.vue"
import Splitter from "./Splitter.vue"
import WindowControls from "./WindowControls.vue"
import DiffViewer from "./DiffViewer.vue"
import MessageThread from "./MessageThread.vue"
import Composer from "./Composer.vue"
import McpDialog from "./McpDialog.vue"
import IntegrationsDialog from "./IntegrationsDialog.vue"
import PromptDock from "./PromptDock.vue"
import FileViewer from "./FileViewer.vue"
import FindBar from "./FindBar.vue"
import ImageLightbox from "./ImageLightbox.vue"
import NotificationMenu from "./NotificationMenu.vue"
import SettingsDialog from "./SettingsDialog.vue"
import ShortcutBadge from "./ShortcutBadge.vue"
import AppTooltip from "./AppTooltip.vue"
import { useApp } from "@/stores/app"
import { useFileViewer } from "@/stores/fileViewer"
import { startFilter, stopFilter } from "@/stores/filter"
import { useGit } from "@/stores/git"
import { useAttention } from "@/stores/attention"
import { attachments, draft, requestComposerFocus } from "@/stores/draft"
import { openRequests, requestOpen, requestPromptStep, requestReplyWaveTest, setHeldModifier, shortcutKeys, togglePronunciation } from "@/stores/shortcuts"
import { openProjectPicker, toggleProjectPicker } from "@/stores/projectPicker"
import { searchOpen, openSearch, focusSearch } from "@/stores/search"
import { findOpen, openFind, closeFind } from "@/stores/find"
import { compactReading, toggleReadingMode } from "@/stores/reading"
import { applyScmWidth, SCM_DEFAULT_WIDTH, SCM_MAX_WIDTH, SCM_MIN_WIDTH, scmWidth, setScmWidth } from "@/stores/layout"
import { theme, toggleTheme } from "@/theme"
import { formatConversationDate, formatConversationDateTime, formatCost, formatTokens, formatTokensPerSecond } from "@/utils/format"

const app = useApp()
const git = useGit()
const fileViewer = useFileViewer()
const attention = useAttention()
const { current, currentID } = app.sessions
const { error, messages, isBusy, awaitingUser, contentBelow, requestScrollToBottom } = app.chat
const { models, selectedModelInfo } = app.server
const { newChat, cycleChat, cycleSession, regenerateTitle, retitling } = app

/** The subscription to launcher handoffs, while the shell is mounted. */
let stopHandoff: (() => void) | undefined

/** The change row whose diff is open; while set, the diff replaces the chat. */
const activeDiff = git.selection
/** A read-only file opened from the file search, when it has nothing to diff. */
const activeFile = fileViewer.view

/**
 * Returning to the conversation — from a diff, a file, or the search — should show
 * where it left off rather than wherever it was scrolled to before, which may be
 * thousands of lines away in a long thread.
 */
watch(
  () => [Boolean(activeDiff.value), Boolean(activeFile.value)],
  ([hadDiff, hadFile], [wasDiff, wasFile]) => {
    if ((wasDiff || wasFile) && !hadDiff && !hadFile) app.chat.requestScrollToBottom()
  },
  // After the DOM update: the thread is only back in the tree once the diff has
  // gone, and a request made before that would not reach it.
  { flush: "post" },
)

/** Settings dialog, opened from the gear in the top bar. */
const settingsOpen = ref(false)

/** Briefly confirm that the session id reached the clipboard. */
const sessionCopied = ref(false)

async function copySessionID() {
  const id = current.value?.id
  if (!id) return
  try {
    await navigator.clipboard.writeText(id)
    sessionCopied.value = true
    setTimeout(() => {
      sessionCopied.value = false
    }, 1500)
  } catch {
    /* clipboard unavailable */
  }
}

const SIDEBAR_KEY = "opencode-projects-studio.sidebar-width"
const SIDEBAR_MIN = 200
const SIDEBAR_MAX = 520
const DEFAULT_SIDEBAR = 264

function loadSidebarWidth() {
  const value = Number(localStorage.getItem(SIDEBAR_KEY))
  return Number.isFinite(value) && value >= SIDEBAR_MIN && value <= SIDEBAR_MAX ? value : DEFAULT_SIDEBAR
}

const sidebarWidth = ref(loadSidebarWidth())

function applySidebarWidth() {
  document.documentElement.style.setProperty("--sidebar-width", `${sidebarWidth.value}px`)
}

/** The separator edits the width live; only the end of a drag is worth saving. */
const sidebarWidthModel = computed({
  get: () => sidebarWidth.value,
  set: (value: number) => {
    sidebarWidth.value = value
    applySidebarWidth()
  },
})

function commitSidebarWidth() {
  try {
    localStorage.setItem(SIDEBAR_KEY, String(sidebarWidth.value))
  } catch {
    /* ignore */
  }
}

/** The source-control panel on the right grows leftwards, so its drag inverts. */
const scmWidthModel = computed({
  get: () => scmWidth.value,
  set: setScmWidth,
})

const title = computed(() => current.value?.title || "New chat")

/**
 * The project the conversation lives in, shown before its title so the header
 * reads as "project › subject" rather than as one anonymous string. The pane is
 * scoped to a single project, so the name comes from that directory; a
 * directory with no project row falls back to its folder name.
 */
const projectLabel = computed(() => app.projects.displayName(app.server.directory.value))

/** The `/connect` dialog, opened by its slash command. */
const integrationsDialog = ref<InstanceType<typeof IntegrationsDialog> | null>(null)
watch(
  () => openRequests.integrations,
  () => integrationsDialog.value?.start(),
)

// Reflect the active chat in the browser tab title.
watch(
  title,
  (value) => {
    document.title = current.value ? `${value} · OpenCode Projects Studio` : "OpenCode Projects Studio"
  },
  { immediate: true },
)

/**
 * Keep the source-control panel pointed at the active project, and re-scan it
 * on a timer: git has no change notification we can subscribe to, so polling
 * is what keeps the file list live while the agent edits the working tree.
 */
watch(
  () => app.server.directory.value,
  (directory) => {
    if (!directory) return
    void git.setDirectory(directory)
    git.startPolling(directory)
  },
  { immediate: true },
)

// Session cost: the higher of the session total and the sum of assistant message
// costs, matching the TUI.
const sessionCost = computed(() => {
  const total = messages.value.reduce((sum, item) => (item.type === "assistant" ? sum + (item.cost ?? 0) : sum), 0)
  return Math.max(current.value?.cost ?? 0, total)
})

// Context usage is taken from the last assistant message that produced output.
const lastAssistant = computed<AssistantMessage | null>(() => {
  const list = messages.value
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]
    if (message.type === "assistant" && (message.tokens?.output ?? 0) > 0) return message
  }
  return null
})

const contextTokens = computed(() => {
  const tokens = lastAssistant.value?.tokens
  if (!tokens) return 0
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
})

const contextLimit = computed(() => {
  const message = lastAssistant.value
  if (message) {
    const model = models.value.find((item) => item.providerID === message.model.providerID && item.id === message.model.id)
    if (model?.limit?.context) return model.limit.context
  }
  return selectedModelInfo.value?.limit?.context ?? 0
})

const contextPercent = computed(() => (contextLimit.value ? Math.round((contextTokens.value / contextLimit.value) * 100) : 0))

const costTitle = computed(() => `Session cost: ${formatCost(sessionCost.value)}`)
// The conversation date, showing a range when it spans more than one day.
const conversationDate = computed(() => formatConversationDate(current.value?.time))
const conversationDateTitle = computed(() => formatConversationDateTime(current.value?.time))
const contextTitle = computed(() =>
  contextLimit.value
    ? `${contextTokens.value.toLocaleString()} tokens (${contextPercent.value}% of context)`
    : `${contextTokens.value.toLocaleString()} tokens`,
)
// The header's context readout: the conversation's own token count, with the
// share of the model's window beside it when that window is known. The count
// leads because it is the figure being read; the percentage stays as the glance
// that says whether the window is filling up.
const contextLabel = computed(() => {
  if (!contextTokens.value) return "—"
  const count = `${formatTokens(contextTokens.value)} tok`
  return contextLimit.value ? `${count} (${contextPercent.value}%)` : count
})

/**
 * Generation speed of that same last reply: the tokens the model produced over
 * the span it took to produce them. Input and cache tokens are prefilled rather
 * than generated, so they are left out of the numerator.
 */
const tokensPerSecond = computed(() => {
  const message = lastAssistant.value
  const tokens = message?.tokens
  const time = message?.time
  if (!tokens || !time?.completed) return 0
  const seconds = (time.completed - time.created) / 1000
  const generated = tokens.output + tokens.reasoning
  return seconds > 0 && generated > 0 ? generated / seconds : 0
})

const tokensPerSecondTitle = computed(() => {
  const message = lastAssistant.value
  const tokens = message?.tokens
  const time = message?.time
  if (!tokens || !time?.completed) return "No reply to measure yet"
  const seconds = (time.completed - time.created) / 1000
  const generated = tokens.output + tokens.reasoning
  return generated > 0 && seconds > 0
    ? `${formatTokens(generated)} generated tokens over ${seconds.toFixed(1)}s (last reply)`
    : "No reply to measure yet"
})

function dismissError() {
  error.value = null
}

/**
 * Shortcuts use `Alt` + a letter; matching on `event.code` keeps them working on
 * macOS, where Option+letter produces a different `event.key`. Holding Alt
 * reveals the key badges on the controls they trigger.
 */
function onKeyDown(event: KeyboardEvent) {
  // Holding a modifier reveals that layer's badges: Alt for the actions, Ctrl for
  // the filters.
  if (event.altKey) setHeldModifier("alt")
  else if (event.ctrlKey || event.metaKey) setHeldModifier("ctrl")

  // Escape closes the find bar even after focus has left its field.
  if (event.key === "Escape" && findOpen.value && !event.defaultPrevented) {
    event.preventDefault()
    closeFind()
    return
  }

  // The incremental filter uses the familiar editor binding: Ctrl+P narrows the
  // source-control list. Chromium's own Ctrl+P print is not wanted here, and with
  // no application menu there is no accelerator keeping it alive. Ctrl+R — the
  // browser's reload — opens the project switcher at the top of the bottom
  // sidebar section instead.
  if ((event.ctrlKey || event.metaKey) && !event.altKey) {
    // Ctrl+F finds within the open conversation, the browser's own binding.
    // The conversation search across sessions stays on Alt+F.
    if (event.code === "KeyF") {
      event.preventDefault()
      openFind()
      return
    }
    // Ctrl+PageDown / Ctrl+PageUp walk the all-projects chat list, the way the
    // same pair walks tabs elsewhere: down toward the older conversations, up
    // toward the newer ones. A handler closer to the target (the composer's slash
    // menu) may already have claimed the key, so leave it be.
    if (!event.defaultPrevented && (event.code === "PageDown" || event.code === "PageUp")) {
      event.preventDefault()
      void cycleChat(event.code === "PageDown" ? 1 : -1)
      return
    }
    // Ctrl+ArrowUp / Ctrl+ArrowDown walk the open project's conversations in the
    // sidebar's newest-first order: up toward the newer ones, down toward the
    // older. Over a diff they walk the changed files instead, in the panel's
    // order. Alt+arrow is the prompt-stepping pair, so the two never collide.
    // Once more a closer handler — the composer's slash menu, a sidebar filter,
    // the focused project list — may have claimed the arrows.
    if (!event.defaultPrevented && (event.code === "ArrowUp" || event.code === "ArrowDown")) {
      event.preventDefault()
      if (activeDiff.value) void git.cycleDiff(event.code === "ArrowDown" ? 1 : -1)
      else void cycleSession(event.code === "ArrowDown" ? 1 : -1)
      return
    }
    // Ctrl+Shift+I opens the Google Photos picker for the composer. The Shift is
    // part of the chord — Ctrl+I alone stays free for what the focused field or
    // the browser wants with it — and keeping the handler here lets the default
    // Chromium devtools assignment be suppressed even with no application menu.
    if (event.shiftKey && event.code === shortcutKeys.photos) {
      event.preventDefault()
      requestOpen("photos")
      return
    }
    if (event.code === "KeyR") {
      event.preventDefault()
      // The switcher lives in the chat sidebar, which the conversation search
      // replaces; with that page up the key has nothing to open.
      if (!searchOpen.value) openProjectPicker()
      return
    }
    if (event.code === "KeyP") {
      event.preventDefault()
      startFilter()
      return
    }
    // Ctrl+T opens a fresh blank tab in the browser the system already has
    // running and brings it to the front — the one browser gesture the studio
    // does not have of its own. A page cannot reach the tab strip, so the main
    // process hands the request to the system's opener; in a plain browser the
    // key belongs to Chrome and never reaches this handler.
    if (event.code === "KeyT") {
      event.preventDefault()
      void desktopBridge()?.shell.openNewTab()
      return
    }
  }

  if (!event.altKey) return
  switch (event.code) {
    case shortcutKeys.model:
      event.preventDefault()
      requestOpen("model")
      break
    case shortcutKeys.project:
      event.preventDefault()
      if (!searchOpen.value) toggleProjectPicker()
      break
    case shortcutKeys.attention:
      event.preventDefault()
      requestOpen("attention")
      break
    case shortcutKeys.sessions:
      event.preventDefault()
      requestOpen("sessions")
      break
    case shortcutKeys.chats:
      event.preventDefault()
      requestOpen("chats")
      break
    case shortcutKeys.search:
      event.preventDefault()
      // With the page already open the press toggles between the open project
      // and every project, and brings focus back to the field if it left it.
      if (searchOpen.value) focusSearch()
      else openSearch()
      break
    case shortcutKeys.effort:
      event.preventDefault()
      requestOpen("effort")
      break
    case shortcutKeys.tools:
      event.preventDefault()
      requestOpen("tools")
      break
    case shortcutKeys.pronounce:
      event.preventDefault()
      togglePronunciation()
      break
    case shortcutKeys.theme:
      event.preventDefault()
      toggleTheme()
      break
    case shortcutKeys.stop:
      event.preventDefault()
      // Stop has a second meaning: with nothing running and nothing typed, the
      // same gesture nudges the model onward, so a conversation stalled after a
      // stop can be resumed without reaching for the keyboard to type "go on".
      // Only from the conversation itself: with a diff or a file filling the
      // pane the composer is not on screen, so "nothing typed" is not something
      // the shortcut can see.
      if (isBusy.value || awaitingUser.value) void app.abort()
      else if (!activeDiff.value && !activeFile.value && !draft.value.trim() && attachments.value.length === 0)
        void app.continueTurn()
      break
    case shortcutKeys.promptUp:
      // The composer's command menu walks its rows with the arrows, and claims
      // them with `preventDefault`; a closer handler wins, as it does for the
      // page-stepping pair above. Over a diff the same pair jumps between the
      // diffed sections, which the viewer claims for itself.
      if (event.defaultPrevented || activeDiff.value) break
      event.preventDefault()
      requestPromptStep("up")
      break
    case shortcutKeys.promptDown:
      if (event.defaultPrevented || activeDiff.value) break
      event.preventDefault()
      requestPromptStep("down")
      break
    case shortcutKeys.newChat:
      event.preventDefault()
      void newChat()
      break
    case shortcutKeys.focusChat:
      event.preventDefault()
      requestComposerFocus()
      break
    case shortcutKeys.testReplyWave:
      event.preventDefault()
      requestReplyWaveTest()
      break
    case shortcutKeys.retitle:
      event.preventDefault()
      if (current.value) void regenerateTitle()
      break
    default:
      break
  }
}

function onKeyUp(event: KeyboardEvent) {
  // Clear as soon as neither modifier is down, so the badges outlive the letter
  // but not the modifier.
  if (!event.altKey && !event.ctrlKey && !event.metaKey) setHeldModifier(null)
}

function onBlur() {
  setHeldModifier(null)
}

function onPopState() {
  void app.openInitialSession()
}

onMounted(() => {
  applySidebarWidth()
  applyScmWidth()
  // A notification click opens the conversation it names.
  attention.start({
    onFocusSession: (sessionID) => {
      void app.openSessionByID(sessionID)
    },
  })
  // The launcher's Enter hands a prompt to the running window through the
  // loopback endpoint; the main process pushes it here, where the opencode
  // client already lives. The session id goes back so the caller can be told
  // which conversation its request opened.
  stopHandoff = desktopBridge()?.studio?.onHandoff((request) => {
    void (async () => {
      let result: StudioHandoffResult
      try {
        result = await app.openHandoff(request)
      } catch (cause) {
        result = { error: cause instanceof Error ? cause.message : String(cause) }
      }
      if (request.requestId) desktopBridge()?.studio?.completeHandoff?.(request.requestId, result)
    })()
  })
  window.addEventListener("keydown", onKeyDown)
  window.addEventListener("keyup", onKeyUp)
  window.addEventListener("blur", onBlur)
  window.addEventListener("popstate", onPopState)
})
onBeforeUnmount(() => {
  stopHandoff?.()
  git.stopPolling()
  stopFilter()
  window.removeEventListener("keydown", onKeyDown)
  window.removeEventListener("keyup", onKeyUp)
  window.removeEventListener("blur", onBlur)
  window.removeEventListener("popstate", onPopState)
  setHeldModifier(null)
})
</script>

<template>
  <div class="shell" :class="{ searching: searchOpen }">
    <div class="sidebar-host">
      <Sidebar />
    </div>
    <Splitter
      v-model="sidebarWidthModel"
      class="sidebar-splitter"
      :min="SIDEBAR_MIN"
      :max="SIDEBAR_MAX"
      :reset-to="DEFAULT_SIDEBAR"
      label="Resize sidebar"
      @commit="commitSidebarWidth"
    />

    <main class="main">
      <DiffViewer v-if="activeDiff" />
      <FileViewer v-else-if="activeFile" />

      <template v-else>
        <header class="topbar drag-region">
          <div class="heading">
            <AppTooltip v-if="projectLabel" :label="projectLabel" :hint="app.server.directory.value">
              <span class="heading-project">{{ projectLabel }}</span>
            </AppTooltip>
            <span v-if="projectLabel" class="heading-sep" aria-hidden="true">›</span>
            <h1 class="title">{{ title }}</h1>
          </div>
          <div v-if="current" class="stats">
            <AppTooltip v-if="conversationDate" :label="conversationDateTitle">
              <span class="stat">{{ conversationDate }}</span>
            </AppTooltip>
            <span v-if="conversationDate" class="stat-divider">·</span>
            <AppTooltip :label="costTitle">
              <span class="stat">{{ formatCost(sessionCost) }}</span>
            </AppTooltip>
            <span class="stat-divider">·</span>
            <AppTooltip :label="contextTitle">
              <span class="stat" :class="{ warn: contextPercent >= 80 }">
                {{ contextLabel }}
              </span>
            </AppTooltip>
            <span class="stat-divider">·</span>
            <AppTooltip :label="tokensPerSecondTitle">
              <span class="stat">{{ formatTokensPerSecond(tokensPerSecond) }}</span>
            </AppTooltip>
          </div>
          <AppTooltip
            :label="retitling ? 'Regenerating title…' : 'Regenerate title'"
            keys="Alt+G"
            :disabled="!current || retitling"
          >
            <button
              class="app-btn title-btn"
              :disabled="!current || retitling"
              aria-label="Regenerate title"
              @click="regenerateTitle()"
            >
              <Sparkles :size="16" />
              <ShortcutBadge placement="inside" modifier="alt" key-label="G" />
            </button>
          </AppTooltip>
          <AppTooltip :label="compactReading ? 'Show every step' : 'Compact view: text only'">
            <button
              class="mode-btn"
              :class="{ on: compactReading }"
              :aria-label="compactReading ? 'Show every step' : 'Compact view: text only'"
              @click="toggleReadingMode()"
            >
              <Rows3 v-if="compactReading" :size="16" />
              <MessageSquareText v-else :size="16" />
            </button>
          </AppTooltip>
          <AppTooltip :label="theme === 'dark' ? 'Light theme' : 'Dark theme'" keys="Alt+D">
            <button class="theme-btn" aria-label="Toggle dark mode" @click="toggleTheme()">
              <Sun v-if="theme === 'dark'" :size="16" />
              <Moon v-else :size="16" />
              <ShortcutBadge placement="inside" modifier="alt" key-label="D" />
            </button>
          </AppTooltip>
          <NotificationMenu
            :muted="attention.muted.value"
            @toggle="attention.toggleMute()"
            @test="attention.testSound()"
          />
          <AppTooltip label="Settings">
            <button class="app-btn" aria-label="Settings" @click="settingsOpen = true">
              <Settings :size="16" />
            </button>
          </AppTooltip>
          <AppTooltip :label="current ? 'Copy session id' : 'No conversation open'" :hint="current?.id">
            <button
              class="app-btn"
              :class="{ active: sessionCopied }"
              aria-label="Copy session id"
              @click="copySessionID"
            >
              <Check v-if="sessionCopied" :size="16" />
              <Hash v-else :size="16" />
            </button>
          </AppTooltip>
          <!-- When the source-control panel collapses on a narrow window its
               header leaves with it, so the window buttons move here. -->
          <div class="fallback-controls">
            <WindowControls />
          </div>
        </header>

        <FindBar v-if="findOpen" />

        <MessageThread>
          <!-- Questions and permission cards belong to the conversation, so they
               follow the last message instead of sitting beside the composer. -->
          <PromptDock />
        </MessageThread>

        <div class="bottom">
          <div v-if="error" class="error-banner">
            <CircleAlert :size="15" />
            <span>{{ error }}</span>
            <button @click="dismissError"><X :size="14" /></button>
          </div>
          <Composer v-else />

          <!-- The way back to the end of the conversation. It hangs at the bottom
               of the window rather than in the thread's own corner: the thread
               ends above the composer, and this is chrome for the whole pane. It
               takes the same right inset as the step buttons the thread draws,
               so the three stand in one column. -->
          <AppTooltip v-if="contentBelow" label="Scroll to the end of the conversation" side="top">
            <button
              type="button"
              class="to-bottom float-pill"
              aria-label="Scroll to the end of the conversation"
              @click="requestScrollToBottom()"
            >
              <ArrowDownToLine :size="14" />
            </button>
          </AppTooltip>
        </div>
      </template>
    </main>

    <ImageLightbox />

    <Splitter
      v-model="scmWidthModel"
      class="scm-splitter"
      :min="SCM_MIN_WIDTH"
      :max="SCM_MAX_WIDTH"
      :reset-to="SCM_DEFAULT_WIDTH"
      invert
      label="Resize source control panel"
    />
    <div class="scm-host">
      <SourceControl />
    </div>

    <McpDialog />
    <IntegrationsDialog ref="integrationsDialog" />
    <SettingsDialog :open="settingsOpen" @close="settingsOpen = false" />
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  height: 100%;
  overflow: hidden;
  position: relative;
}
.sidebar-host {
  flex: none;
  height: 100%;
}
.scm-host {
  flex: none;
  height: 100%;
  display: flex;
}
/* The right panel gives way first: below this width the two panels together
   would squeeze the conversation. Its header carries the window buttons, so
   those move to the centre pane's header while the panel is collapsed. */
.fallback-controls {
  display: none;
  flex: none;
}
@media (max-width: 1200px) {
  .scm-host,
  .scm-splitter {
    display: none;
  }
  .fallback-controls {
    display: flex;
  }
}
/* The left sidebar gives way second, only when the window is tighter still. */
@media (max-width: 720px) {
  .sidebar-host {
    display: none;
  }
  /* Search has no full-page view any more: overlay the sidebar on small
     screens so results stay reachable. */
  .shell.searching .sidebar-host {
    display: flex;
    position: fixed;
    inset: 0;
    z-index: 30;
  }
  .shell.searching .sidebar-host :deep(.sidebar) {
    width: 100%;
  }
  /* The sidebar's separator goes with it: a lone band at the window's edge
     would be a handle to nothing. */
  .sidebar-splitter {
    display: none;
  }
}
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  /* The find bar floats over the conversation, anchored to this pane. */
  position: relative;
  /* The header asks how much room the centre pane has, not the window: at the
     same window width the sidebars changing leave the title a different share. */
  container: pane / inline-size;
}
.topbar {
  position: relative;
  z-index: 2;
  height: var(--header-height);
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 18px;
  background: color-mix(in srgb, var(--bg) 85%, transparent);
  backdrop-filter: blur(8px);
}
/* Fade the top of the conversation toward the header. */
.topbar::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 100%;
  height: 14px;
  background: linear-gradient(to bottom, var(--bg), transparent);
  pointer-events: none;
  z-index: 1;
}
/* The header's subject, in two parts that read as different kinds of thing: the
   project is the rows' own eyebrow — uppercase, tracked, in the accent colour —
   and the conversation's own title is the loud line after it. The eyebrow keeps
   its label weight here rather than growing into a chip or a heading of its own,
   so the two never run together into one long string. */
.heading {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}
.heading-project {
  flex: none;
  max-width: 38%;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1.6;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* The chevron between the two parts: a breadcrumb mark, so the eyebrow reads as
   the title's parent rather than as a prefix of the title itself. */
.heading-sep {
  flex: none;
  color: var(--text-muted);
  font-size: 12px;
}
.title {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* A flex item will not shrink below its content without this, so a long title
     is not ellipsised — it pushes the header row wider than the window. */
  min-width: 0;
  flex: 1;
}
.stats {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
/* When the centre pane is tight, the project and conversation title move to a
   row of their own below the stats and controls, where they have the full width
   instead of being ellipsised to a few characters beside them. */
@container pane (max-width: 820px) {
  .topbar {
    height: auto;
    flex-wrap: wrap;
    gap: 4px 8px;
    padding: 6px 16px 8px;
  }
  .stats {
    margin-right: auto;
  }
  .topbar .heading {
    order: 2;
    flex: 1 0 100%;
    padding-top: 2px;
  }
}
.stat {
  cursor: default;
  white-space: nowrap;
}
.stat:hover {
  color: var(--text-muted);
}
.stat.warn {
  color: var(--accent);
}
.stat-divider {
  opacity: 0.5;
}
/* A containing block for its key badge, or the badge anchors to the header and
   lands on top of a neighbour. */
.theme-btn {
  position: relative;
}
.app-btn,
.theme-btn,
.mode-btn,
.share-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 5px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
}
.app-btn:hover,
.theme-btn:hover,
.mode-btn:hover,
.share-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.title-btn {
  position: relative;
}
.title-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.title-btn:disabled:hover {
  background: transparent;
  color: var(--text-muted);
}
/* The compact view is a mode, not an action, so the button stays marked while it
   is on: the accent is the theme's own "this is in effect" colour. */
.mode-btn.on {
  color: var(--accent);
}
.app-btn.active,
.share-btn.copied,
.share-btn.active {
  color: #4ade80;
}
.bottom {
  position: relative;
  flex: none;
}
/* The way back to the end of the conversation: the same pill the thread's step
   buttons wear, at the bottom of the window, in the composer's row, so the three
   controls stand in one column down the pane's right edge. */
.to-bottom {
  position: absolute;
  right: 12px;
  bottom: 12px;
  z-index: 2;
}
/* Below this the composer keeps only a 16px gutter — the same breakpoint its own
   card narrows at — and the corner belongs to its send button, so there is no
   lane left for this one to float in. */
@media (max-width: 900px) {
  .to-bottom {
    display: none;
  }
}
/* Fade the conversation out as it approaches the composer. */
.bottom::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: -10px;
  height: 10px;
  background: linear-gradient(to bottom, transparent, var(--bg));
  pointer-events: none;
  z-index: 1;
}
.error-banner {
  max-width: var(--content-width);
  margin: 0 auto 10px;
  width: calc(100% - 40px);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  color: var(--danger);
  border-radius: var(--radius-sm);
  font-size: 13px;
}
.error-banner span {
  flex: 1;
}
.error-banner button {
  background: transparent;
  border: none;
  color: inherit;
  display: inline-flex;
}</style>
