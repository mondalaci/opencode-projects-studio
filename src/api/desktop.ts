/**
 * Typed access to the Electron preload bridge.
 *
 * The app also runs in a plain browser (for pure-UI development), where
 * `window.opencodeDesktop` is absent. Callers must check `desktopAvailable` and
 * degrade gracefully instead of assuming the git IPC surface exists.
 */

import type { ModelRef } from "@/api/types"
import type { ConversationState } from "@/utils/sessionState"

export type GitScope = "staged" | "worktree" | "untracked"

export interface GitRepoInfo {
  isRepo: boolean
  /** Why the directory is not usable as a repository. */
  reason?: "no directory" | "git-not-installed" | "not-a-repository"
  root?: string
  name?: string
  branch?: string | null
  head?: string | null
}

export interface GitFileEntry {
  /** Repository-relative path (the new path for renames). */
  path: string
  /** Previous path, present for renames and copies. */
  origPath?: string
  /** Index (staged) status code: `M`, `A`, `D`, `R`, `C`, `?`, or space. */
  index: string
  /** Working-tree status code: `M`, `D`, `R`, `?`, or space. */
  worktree: string
  untracked: boolean
  staged: boolean
  unstaged: boolean
}

export interface GitUnpushed {
  /** Commits on HEAD that the upstream (or any remote) does not contain. */
  count: number
  /** The tracked upstream, e.g. `origin/main`, or null when none is set. */
  upstream: string | null
}

export interface GitStatusResult extends GitRepoInfo {
  files: GitFileEntry[]
  /** Committed-but-unpushed work, which the file list does not reveal. */
  unpushed?: GitUnpushed
  error?: string
}

/** One repository directly under a project folder that is not a repository. */
export interface GitSubrepoInfo {
  /** Absolute path of the repository root, and what its diffs are read from. */
  dir: string
  name: string
  root?: string
  branch?: string | null
  head?: string | null
  files: GitFileEntry[]
  error?: string
}

/** The grouped answer for a project folder that is not itself a repository. */
export interface GitSubreposResult {
  /** True when the folder is inside a repository after all, in which case `repos` is empty. */
  isRepo: boolean
  reason?: GitRepoInfo["reason"]
  repos: GitSubrepoInfo[]
}

export interface GitDiffRequest {
  dir: string
  path: string
  scope: GitScope
}

export interface GitDiffResult {
  ok: boolean
  patch?: string
  binary?: boolean
  truncated?: boolean
  error?: string
  root?: string
  /** The old side's full text, so the viewer can show the whole file. */
  oldText?: string
  /** The new side's full text. */
  newText?: string
  /** False when a side was too large or binary: the viewer then shows hunks only. */
  complete?: boolean
}

export interface GitOpResult {
  ok: boolean
  error?: string
}

export interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  desktop: boolean
  /** Whether an application menu is installed (false on the chromeless platforms). */
  menu: boolean
}

/** A window's geometry in DIP, with the minimum size it may be resized to. */
export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
  minWidth: number
  minHeight: number
}

export interface FileListResult {
  ok: boolean
  error?: string
  /** Repository root, or the project directory when it is not a repository. */
  root?: string
  isRepo?: boolean
  /** Project-relative paths, sorted. */
  files: string[]
  /** True when the walk hit its cap and the list is incomplete. */
  truncated?: boolean
}

export interface FileReadResult {
  ok: boolean
  error?: string
  text?: string
  binary?: boolean
  /** Size on disk, in bytes. */
  size?: number
  /** True when only the head of the file was returned. */
  truncated?: boolean
  /** Where the file is on disk, resolved against the project when it was relative. */
  absolute?: string
}

/** An image a reply points at by absolute path, as a data URL. */
export interface FileImageResult {
  ok: boolean
  error?: string
  /** The image itself, base64-encoded, ready to be an `img` source. */
  dataUrl?: string
  /** Size on disk, in bytes. */
  size?: number
}

/**
 * A media file for the read-only view — the shape an artifact link lands in
 * when the file is not text, so a TTS sample plays instead of reading "binary
 * file — nothing to show".
 */
export interface FilePreviewResult {
  ok: boolean
  error?: string
  /** Which element draws it, taken from the MIME type. */
  kind?: "image" | "audio" | "video"
  mime?: string
  /** The file itself, base64-encoded, ready to be a `src`. */
  dataUrl?: string
  /** Size on disk, in bytes. */
  size?: number
}

/** The outcome of handing a linked file to the OS default application. */
export interface FileOpenResult {
  ok: boolean
  error?: string
  /** The resolved absolute path that was opened. */
  path?: string
}

/**
 * Desktop attention: the popup for a conversation that wants a human.
 *
 * There is no badge — the notification is the attention surface, and clicking
 * it brings the conversation it names back. The tray only shows/hides the
 * window and quits.
 */
export interface DesktopAttentionApi {
  /**
   * A desktop notification. `sessionID` focuses a studio conversation when the
   * notification is clicked; `url` opens a web chat conversation in the browser
   * instead, since the browser owns that one.
   */
  notify(payload: { title: string; body: string; sessionID?: string; url?: string }): Promise<void>
  /** A notification clicked in the main process; names the conversation. */
  onFocusSession(listener: (sessionID: string) => void): () => void
}

/** Workspace files, for quick open and for the files a reply links to. */
export interface DesktopFilesApi {
  list(directory: string): Promise<FileListResult>
  /**
   * Read a file for the read-only view. `path` is project-relative, or absolute
   * (or `~`-anchored) when it names a file outside the project, as an artifact
   * link in a reply does.
   */
  read(request: { dir: string; path: string }): Promise<FileReadResult>
  /**
   * A media file for the read-only view, as a data URL. The path is resolved as
   * `read` resolves it; a file without a known preview format is refused.
   */
  preview(request: { dir: string; path: string }): Promise<FilePreviewResult>
  /**
   * Open a linked file with the OS default application (`xdg-open` on Linux).
   * The path is resolved as `read` resolves it, so a relative link lands on its
   * project file.
   */
  open(request: { dir: string; path: string }): Promise<FileOpenResult>
  /** An image a reply points at by absolute path, as a data URL. */
  image(absolute: string): Promise<FileImageResult>
}

/** Optional labels for the native directory picker. */
export interface DirectoryPickOptions {
  title?: string
  buttonLabel?: string
}

/**
 * Native OS dialogs a page cannot open itself.
 *
 * The sidebar's "Add project" needs a folder picker, which is a main-process
 * surface; in a browser the directory is typed in by hand instead.
 */
export interface DesktopDialogApi {
  /** The directory chosen in the OS picker, or null when it is cancelled. */
  pickDirectory(options?: DirectoryPickOptions): Promise<string | null>
}

/** The result of writing to the runtime config file. */
export interface ConfigWriteResult {
  ok: boolean
  error?: string
}

/**
 * The studio's runtime config file (`opencode-projects-studio.json`).
 *
 * The renderer reads the file over HTTP in a browser, but only the desktop app
 * can write it — a page cannot touch the file a static server serves — so the
 * sidebar's Hide/Unhide actions go through here.
 */
export interface DesktopConfigApi {
  /** The `hideProjects` patterns as stored. */
  hiddenProjects(): Promise<string[]>
  /** Replace `hideProjects`, keeping every other key in the file. */
  setHiddenProjects(patterns: string[]): Promise<ConfigWriteResult>
  /** The `privateProjects` patterns as stored. */
  privateProjects(): Promise<string[]>
  /** Replace `privateProjects`, keeping every other key in the file. */
  setPrivateProjects(patterns: string[]): Promise<ConfigWriteResult>
  /** The global toggle-window accelerator as stored, or `""`. */
  toggleWindowShortcut(): Promise<string>
  /** Replace `toggleWindowShortcut` and register it; a refused key is rolled back. */
  setToggleWindowShortcut(accelerator: string): Promise<ConfigWriteResult>
}

/**
 * opencode's own data, reached around its HTTP API.
 *
 * There is no project-delete endpoint, so the desktop app removes the project
 * from the local opencode database directly.
 */
export interface DesktopOpencodeApi {
  deleteProject(projectID: string): Promise<ConfigWriteResult>
}

/** Material for one title-generation request. */
export interface TitleGenerateRequest {
  currentTitle: string
  firstPrompt: string
  transcript: string
}

export interface TitleGenerateResult {
  ok: boolean
  title?: string
  error?: string
}

/** On-demand title regeneration; the main process owns the model credential. */
export interface DesktopTitlesApi {
  generate(request: TitleGenerateRequest): Promise<TitleGenerateResult>
}

/** One conversation as the web chat app reports it. */
export interface WebChatConversation {
  id: string
  title: string
  /** The project directory the conversation lives in, when it reported one. */
  project: string
  state: ConversationState
  reason: string
}

/** One reporting browser tab. */
export interface WebChatClient {
  /** Stable per-tab id, so two tabs are two entries. */
  client: string
  /** The app root, so a conversation can be opened in the browser. */
  url: string
  /** When the last report arrived; the main process drops stale clients. */
  at: number
  /** How many conversations the tab has open, with news or without. */
  open: number
  /** The tab as a whole. */
  state: ConversationState
  /** Only the conversations with something to say: idle ones are not reported. */
  conversations: WebChatConversation[]
}

/** Every live web chat tab, as the main process sees them. */
export interface WebChatPicture {
  at: number
  clients: WebChatClient[]
}

/** Conversation state reported by the web chat app, on its way to the attention policy. */
export interface DesktopWebChatApi {
  /** The current picture, for a renderer that has just loaded. */
  current(): Promise<WebChatPicture | null>
  /** Subscribe to changes; returns an unsubscribe function. */
  onStatus(listener: (picture: WebChatPicture) => void): () => void
}

/**
 * A prompt handed to the window from outside — x11launch's Enter, for one.
 *
 * The caller names the project and the text; creating the conversation is the
 * renderer's job, because that is where the opencode client and the model
 * choice live.
 */
export interface StudioHandoffFile {
  mime: string
  name?: string
  /** The bytes as a data: URL — the only form a launcher can hand over. */
  dataUrl: string
  /** Where the file sits in `query`, so it lands between its words. */
  mention?: { start: number; end: number; text: string }
}

export interface StudioHandoff {
  /** The project directory the conversation belongs to. */
  directory: string
  /** The prompt to send; empty means "just open a new conversation". */
  query: string
  /** Optional title for the new conversation. */
  title?: string
  /** Pictures carried with the prompt, anchored into `query` by their mentions. */
  files?: StudioHandoffFile[]
  /**
   * The model the conversation should run on — the launcher's model tag. Its
   * identity only: the name a server gives a model is its own business, and a
   * model this server does not offer falls back to the app's default rather
   * than starting a conversation that cannot run.
   */
  model?: ModelRef
  /**
   * Deliver the prompt without raising the window or moving the studio: the
   * conversation is started and listed, but the project and conversation on
   * screen stay put. "Send without switching", for the launcher's Ctrl+Enter.
   */
  background?: boolean
  /** Correlation id the main process attaches when forwarding a handoff. */
  requestId?: string
}

/** The outcome the renderer reports for a handed-off conversation. */
export interface StudioHandoffResult {
  /** The conversation it created; absent when creation failed. */
  sessionID?: string
  /** A prompt-delivery problem after the conversation existed, or the failure. */
  error?: string
}

/** One model as the launcher's picker offers it. */
export interface StudioModelOffer {
  providerID: string
  id: string
  /** The catalogue's friendly name, or the raw id when it has none. */
  name: string
  /** The provider's own name, for the line under the model. */
  providerName: string
  /** The effort levels (variant ids) this model offers, in catalogue order. */
  variants: string[]
}

/** What `/models` publishes: the starred models, and the app's own default. */
export interface StudioModelList {
  favorites: StudioModelOffer[]
  default: StudioModelOffer | null
}

/** Handoffs from the loopback endpoint, relayed by the main process. */
export interface DesktopStudioApi {
  /** Subscribe to handoffs; returns an unsubscribe function. */
  onHandoff(listener: (request: StudioHandoff) => void): () => void
  /**
   * Report the session a handoff created, so the loopback caller can be
   * answered with it. Absent in older preloads and outside Electron.
   */
  completeHandoff?(requestId: string, result: StudioHandoffResult): void
  /**
   * Publish the models a launcher may offer, for the loopback `/models`. The
   * list is pushed whole whenever it changes — it is this window's own
   * localStorage that holds the starred keys.
   */
  publishModels(list: StudioModelList): void
}

/**
 * Audio lifecycle. The main process knows when the system has resumed, which a
 * long-lived AudioContext cannot survive on its own, so it tells the renderer to
 * rebuild the chime's context.
 */
export interface DesktopAudioApi {
  /** Subscribe to "the system resumed"; returns an unsubscribe function. */
  onReset(listener: () => void): () => void
}

/** A point in the same DIP space as window bounds. */
export interface ScreenPoint {
  x: number
  y: number
}

/** Controls for the chromeless window, which draws its own title bar. */
export interface DesktopWindowApi {
  minimize(): Promise<void>
  /** Toggles maximize/restore; observe `onMaximizedChange` for the result. */
  toggleMaximize(): Promise<void>
  close(): Promise<void>
  isMaximized(): Promise<boolean>
  /** Subscribe to maximize/unmaximize; returns an unsubscribe function. */
  onMaximizedChange(listener: (maximized: boolean) => void): () => void
  /** Current geometry, so a drag can be applied to it incrementally. */
  bounds(): Promise<WindowBounds | null>
  setBounds(bounds: Partial<WindowBounds>): Promise<void>
  /**
   * Cursor position in window-bounds coordinates. Resize drags must use this
   * rather than `MouseEvent.screenX`: a drag that moves the window also moves
   * its coordinate space, so event deltas would feed back on themselves.
   */
  cursorPoint(): Promise<ScreenPoint>
}

export interface DesktopBridge {
  desktop: true
  platform: NodeJS.Platform
  git: {
    repo(directory: string): Promise<GitRepoInfo>
    status(directory: string): Promise<GitStatusResult>
    /** The repositories directly under a folder that is not itself a repository. */
    subrepos(directory: string): Promise<GitSubreposResult>
    diff(request: GitDiffRequest): Promise<GitDiffResult>
    stage(request: { dir: string; path: string }): Promise<GitOpResult>
    unstage(request: { dir: string; path: string }): Promise<GitOpResult>
  }
  files: DesktopFilesApi
  dialog: DesktopDialogApi
  config: DesktopConfigApi
  opencode: DesktopOpencodeApi
  titles: DesktopTitlesApi
  attention: DesktopAttentionApi
  webchat: DesktopWebChatApi
  studio: DesktopStudioApi
  audio: DesktopAudioApi
  shell: {
    reveal(target: string): Promise<void>
    /** A fresh blank tab in the system browser, raised to the front. */
    openNewTab(): Promise<void>
    openExternal(url: string): Promise<void>
    openPath(target: string): Promise<string>
    info(): Promise<AppInfo>
  }
  window: DesktopWindowApi
}

declare global {
  interface Window {
    opencodeDesktop?: DesktopBridge
  }
}

/** The preload bridge, or undefined when running in a plain browser. */
export function desktopBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.opencodeDesktop
}

/** Whether git-backed features are available in this runtime. */
export function gitAvailable(): boolean {
  return Boolean(desktopBridge()?.git)
}

/** Whether the runtime config file can be written (the desktop app, not a browser). */
export function configWritable(): boolean {
  return Boolean(desktopBridge()?.config)
}

/** Whether the OS folder picker is available (the desktop app, not a browser). */
export function directoryPickerAvailable(): boolean {
  return Boolean(desktopBridge()?.dialog)
}

/** Whether a project can be deleted, which needs opencode's local database. */
export function projectDeleteAvailable(): boolean {
  return Boolean(desktopBridge()?.opencode)
}

/** Whether the window draws its own title bar (no OS decoration). */
export function windowControlsAvailable(): boolean {
  return Boolean(desktopBridge()?.window)
}

/** Whether on-demand title generation can reach the provider credential. */
export function titleGenerationAvailable(): boolean {
  return Boolean(desktopBridge()?.titles)
}
