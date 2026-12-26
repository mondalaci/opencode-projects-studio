/**
 * Preload bridge.
 *
 * Exposes a deliberately small, promise-based surface on `window.opencodeDesktop`.
 * The renderer never sees `ipcRenderer`, `require`, or the filesystem: it can
 * only ask the main process for git data, open a native dialog, and let it open
 * things externally.
 */
const { contextBridge, ipcRenderer } = require("electron")

const git = {
  /** Repository that contains `directory`, or `{ isRepo: false }`. */
  repo: (directory) => ipcRenderer.invoke("git:repo", directory),
  /** Uncommitted changes in the repository that contains `directory`. */
  status: (directory) => ipcRenderer.invoke("git:status", directory),
  /** The repositories directly under `directory`, when it is not a repository. */
  subrepos: (directory) => ipcRenderer.invoke("git:subrepos", directory),
  /** Unified patch for one file: `{ dir, path, scope }` where scope is
   *  "staged", "worktree" or "untracked". */
  diff: (request) => ipcRenderer.invoke("git:diff", request),
  stage: (request) => ipcRenderer.invoke("git:stage", request),
  unstage: (request) => ipcRenderer.invoke("git:unstage", request),
}

const shellApi = {
  /** Show a file in the OS file manager. */
  reveal: (target) => ipcRenderer.invoke("shell:reveal", target),
  /** Open a fresh blank tab in the system browser and bring it to the front. */
  openNewTab: () => ipcRenderer.invoke("shell:open-new-tab"),
  /** Open an http(s) URL in the OS browser. */
  openExternal: (url) => ipcRenderer.invoke("shell:open-external", url),
  /** Open a path with the OS default application. */
  openPath: (target) => ipcRenderer.invoke("shell:open-path", target),
  info: () => ipcRenderer.invoke("app:info"),
}

/** Workspace files, so the renderer can offer an incremental file search. */
const filesApi = {
  /** Sorted project-relative paths, ignoring whatever git ignores. */
  list: (directory) => ipcRenderer.invoke("files:list", directory),
  /** Read one file for the read-only viewer. */
  read: (request) => ipcRenderer.invoke("files:read", request),
  /** A media file — image, sound, video — as a data URL the viewer can show. */
  preview: (request) => ipcRenderer.invoke("files:preview", request),
  /** Open a link's file with the system default application. */
  open: (request) => ipcRenderer.invoke("files:open", request),
  /** An image a reply points at by absolute path, as a data URL. */
  image: (absolute) => ipcRenderer.invoke("files:image", absolute),
}

/** Native OS dialogs a page cannot open itself, such as the folder picker. */
const dialogApi = {
  /** The directory chosen in the OS picker, or null when it is cancelled. */
  pickDirectory: (options) => ipcRenderer.invoke("dialog:pick-directory", options),
}

/** The runtime config file the sidebar's Hide/Unhide actions read and write. */
const configApi = {
  hiddenProjects: () => ipcRenderer.invoke("config:hidden-projects"),
  setHiddenProjects: (patterns) => ipcRenderer.invoke("config:set-hidden-projects", patterns),
  privateProjects: () => ipcRenderer.invoke("config:private-projects"),
  setPrivateProjects: (patterns) => ipcRenderer.invoke("config:set-private-projects", patterns),
  toggleWindowShortcut: () => ipcRenderer.invoke("config:toggle-window-shortcut"),
  setToggleWindowShortcut: (accelerator) => ipcRenderer.invoke("config:set-toggle-window-shortcut", accelerator),
}

/**
 * opencode's own data, which its HTTP API does not expose. Deleting a project
 * removes its row from the local opencode database; there is no endpoint for it.
 */
const opencodeApi = {
  deleteProject: (projectID) => ipcRenderer.invoke("opencode:delete-project", projectID),
}

/** Title generation, which needs the main process's provider credential. */
const titlesApi = {
  generate: (request) => ipcRenderer.invoke("titles:generate", request),
}

/** Window controls, since the frame is chromeless and draws its own. */
const windowApi = {
  minimize: () => ipcRenderer.invoke("window:minimize"),
  /** Toggles maximize/restore; observe `onMaximizedChange` for the result. */
  toggleMaximize: () => ipcRenderer.invoke("window:toggle-maximize"),
  close: () => ipcRenderer.invoke("window:close"),
  isMaximized: () => ipcRenderer.invoke("window:is-maximized"),
  /** Current geometry plus the minimum size, for the renderer's resize grips. */
  bounds: () => ipcRenderer.invoke("window:bounds"),
  setBounds: (bounds) => ipcRenderer.invoke("window:set-bounds", bounds),
  /** Cursor position in window-bounds coordinates, for resize drags. */
  cursorPoint: () => ipcRenderer.invoke("window:cursor-point"),
  /** Subscribe to maximize/unmaximize; returns an unsubscribe function. */
  onMaximizedChange: (listener) => {
    const wrapped = (_event, value) => listener(Boolean(value))
    ipcRenderer.on("window:maximized-changed", wrapped)
    return () => ipcRenderer.removeListener("window:maximized-changed", wrapped)
  },
}

/**
 * Attention bridge: the renderer decides when a conversation is worth a popup;
 * the main process shows it and brings the named conversation back on click.
 */
const attentionApi = {
  notify: (payload) => ipcRenderer.invoke("attention:notify", payload),
  onFocusSession: (listener) => {
    const wrapped = (_event, sessionID) => listener(sessionID)
    ipcRenderer.on("attention:focus-session", wrapped)
    return () => ipcRenderer.removeListener("attention:focus-session", wrapped)
  },
}

/**
 * Web chat presence: the conversation states the browser app reports to this
 * process's loopback endpoint. The main process owns the endpoint and the
 * freshness rule; the renderer only draws what it is handed.
 *
 * `current()` is for a renderer that has just started: pushes made before it
 * existed are gone, and without them a reload would blank the web chat section
 * until the next heartbeat.
 */
const webchatApi = {
  current: () => ipcRenderer.invoke("webchat:status-current"),
  onStatus: (listener) => {
    const wrapped = (_event, picture) => listener(picture)
    ipcRenderer.on("webchat:status", wrapped)
    return () => ipcRenderer.removeListener("webchat:status", wrapped)
  },
}

/**
 * Handoff: the launcher asks for a new conversation through the loopback
 * endpoint, and the main process turns that into this push. The renderer owns
 * creating the conversation, since only it has the opencode client and the
 * model choice.
 */
const studioApi = {
  onHandoff: (listener) => {
    const wrapped = (_event, request) => listener(request)
    ipcRenderer.on("studio:handoff", wrapped)
    return () => ipcRenderer.removeListener("studio:handoff", wrapped)
  },
  /**
   * The models a launcher may offer for the next conversation: the starred ones
   * with their catalogue names, and the model a new conversation starts on. The
   * list lives in this window's localStorage, so it is pushed whenever it
   * changes and the main process serves it at the loopback `/models`.
   */
  publishModels: (payload) => ipcRenderer.send("studio:models", payload),
  /**
   * Report the result of a handed-off conversation back to the main process.
   * The loopback `/handoff` caller is still waiting for the session id.
   */
  completeHandoff: (requestId, result) => {
    if (typeof requestId !== "string" || !requestId) return
    ipcRenderer.send("studio:handoff-result", {
      requestId,
      sessionID: typeof result?.sessionID === "string" ? result.sessionID : undefined,
      error: typeof result?.error === "string" ? result.error : undefined,
    })
  },
}

/**
 * Audio lifecycle: the main process tells the renderer when the system has
 * resumed, because a long-lived AudioContext does not survive it. The renderer
 * rebuilds its chime context in response.
 */
const audioApi = {
  onReset: (listener) => {
    const wrapped = () => listener()
    ipcRenderer.on("audio:reset", wrapped)
    return () => ipcRenderer.removeListener("audio:reset", wrapped)
  },
}

contextBridge.exposeInMainWorld("opencodeDesktop", {
  desktop: true,
  platform: process.platform,
  git,
  files: filesApi,
  dialog: dialogApi,
  config: configApi,
  opencode: opencodeApi,
  titles: titlesApi,
  attention: attentionApi,
  webchat: webchatApi,
  studio: studioApi,
  audio: audioApi,
  shell: shellApi,
  window: windowApi,
})
