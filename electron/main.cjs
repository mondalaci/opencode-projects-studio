/**
 * Electron main process.
 *
 * The renderer is the studio UI (Vue + Vite), descended from the kilo-web-chat
 * renderer. Its only Electron-specific dependency is the git bridge, so
 * everything else keeps working when the same build is opened in a plain
 * browser (that bridge is simply unavailable there).
 */
const path = require("node:path")
const fs = require("node:fs")
const { pathToFileURL } = require("node:url")
const { spawn } = require("node:child_process")
const electron = require("electron")

const git = require("./git.cjs")
const files = require("./files.cjs")
const opencodeDb = require("./opencode-db.cjs")
const runtimeConfig = require("./runtime-config.cjs")
const { createNotifier, raiseWindow } = require("./notifications.cjs")
const { createAppTray } = require("./tray.cjs")
const { watchWorkspaceChanges } = require("./workspace.cjs")
const { startStaticServer } = require("./static-server.cjs")
const { createStatusServer, isSessionID } = require("./status-server.cjs")
const photosBroker = require("./photos-broker.cjs")

// With ELECTRON_RUN_AS_NODE=1 in the environment the Electron binary behaves as
// plain Node and `require("electron")` hands back a path string instead of the
// API. Fail loudly instead of with an "undefined is not an object" further down.
if (!electron?.app) {
  console.error(
    "[main] Electron APIs are unavailable. This happens when ELECTRON_RUN_AS_NODE is set in the\n" +
      "       environment; unset it and launch through the packaged Electron binary.",
  )
  process.exit(1)
}

const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  screen,
  shell,
  utilityProcess,
} = electron

/**
 * Where the conversation-search service listens. It runs in its own process
 * (`search-host.cjs`), so this is only the address the renderer is proxied to.
 */
const SEARCH_PORT = Number(process.env.SEARCH_PORT || 27184)

const ROOT = path.join(__dirname, "..")
const DIST = path.join(ROOT, "dist")
/**
 * The runtime config the renderer reads at the site root, and the one file the
 * sidebar's Hide/Unhide actions write. It is the same file in development (Vite
 * serves `public/`) and in production, so both runs see the same hidden list.
 */
const CONFIG_FILE = path.join(ROOT, "public", "opencode-projects-studio.json")
/** The app icon: the "OCP studio" lockup, cut from build/icon-source.png. */
const ICON = path.join(ROOT, "build", "icon.png")
/**
 * Tray-sized version of the mark. Linux panels expect roughly 16-24px and
 * Cinnamon's tray applet shows nothing at all for a full-size window icon.
 */
const TRAY_ICON = path.join(ROOT, "build", "tray.png")
const DEV_URL = process.env.KPS_DEV_URL || ""
/** Optional path: render a screenshot of the first window and exit. */
const CAPTURE_PATH = process.env.KPS_CAPTURE || ""
const CAPTURE_DELAY_MS = Number(process.env.KPS_CAPTURE_DELAY ?? 4000)
/**
 * A conversation to open on the first load: the Cinnamon panel's tile click
 * starts the studio with `KPS_OPEN_SESSION=<id>` when no window is running to
 * answer its `/focus` request.
 */
const OPEN_SESSION = process.env.KPS_OPEN_SESSION || ""

const BACKGROUND = "#1e1e1e"

/** Default geometry, used the first time (and if a saved state is unusable). */
const DEFAULT_WIDTH = 1480
const DEFAULT_HEIGHT = 940

/** The desktop notifier and tray icon, once the app is ready. */
let notifier = null
let tray = null
/** Stop function for the Linux/X11 workspace watcher, once it is running. */
let stopWorkspaceWatch = null
/** The renderer URL, so the tray can recreate a closed window on macOS. */
let appUrl = ""

/** The conversation-search service's process, once it has been forked. */
let searchHost = null
/** A pending restart of the search host, while one is still worth trying. */
let searchRetry = null
/** Set on quit, so a dying host is not mistaken for a crash worth restarting. */
let searchQuitting = false

/**
 * The configured global shortcut that toggles the studio window. The runtime
 * config is polled so a hand edit takes effect without restarting the app; both
 * strings are kept apart so a failed registration is not retried every poll.
 */
const TOGGLE_SHORTCUT_POLL_MS = 1000
let configuredToggleShortcut = ""
let registeredToggleShortcut = ""
let toggleShortcutError = ""
const onToggleShortcutConfigChange = () => applyToggleWindowShortcut()

/**
 * The endpoint the web chat app reports to (and the launcher hands new
 * conversations to), and the subscription that forwards its picture to the
 * renderer.
 */
let statusServer = null
let detachStatus = null
let detachHandoff = null
let detachFocus = null

/**
 * A `/handoff` request is answered only once the renderer has created the
 * conversation and reported its session id back. Each forwarded request gets
 * an id of its own so two callers cannot consume each other's result.
 */
const HANDOFF_TIMEOUT_MS = 30_000
let handoffSequence = 0
const pendingHandoffs = new Map()

/**
 * The renderer holds the attention rollup, so the web chat's picture is pushed
 * to it rather than kept here. A renderer that has just loaded has missed every
 * earlier push — reloading the UI would otherwise blank the web chat section
 * until the next heartbeat — so it also pulls the current picture when it starts
 * (see the `webchat:status-current` handler below).
 */
function broadcastStatus(picture) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send("webchat:status", picture)
  }
}

/**
 * A handed-off prompt is normally the reader asking for this window: raise it
 * before the renderer starts working, so the conversation from the launcher is
 * on screen rather than opened behind another application.
 *
 * A `background` handoff is the exception — the launcher's "send without
 * switching" — and is delivered where it is, leaving the focused window alone.
 * The renderer starts the conversation without moving the studio off what it is
 * showing, so nothing on screen changes: the new chat is simply waiting in the
 * sidebar.
 */
function handOff(request) {
  const [window] = BrowserWindow.getAllWindows()
  if (!window || window.isDestroyed()) {
    console.warn("[main] handoff arrived with no window to open it in")
    return Promise.resolve({ error: "The Studio window is not available.", unavailable: true })
  }
  if (!request.background) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
  const requestId = `handoff-${++handoffSequence}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHandoffs.delete(requestId)
      resolve({ error: "The Studio did not create the conversation in time." })
    }, HANDOFF_TIMEOUT_MS)
    pendingHandoffs.set(requestId, { resolve, timer })
    try {
      window.webContents.send("studio:handoff", { ...request, requestId })
    } catch (error) {
      clearTimeout(timer)
      pendingHandoffs.delete(requestId)
      resolve({ error: error?.message ?? String(error) })
    }
  })
}

/**
 * Toggle the studio window from the configured global shortcut.
 *
 * When the window is already in front, the shortcut hides it; from any other
 * state — hidden, minimised, or visible behind another application — it brings
 * the window forward. The handler resolves the window each time, so a window
 * re-created on macOS keeps working without re-registering the shortcut.
 */
function toggleStudioWindow() {
  const [window] = BrowserWindow.getAllWindows()
  if (!window || window.isDestroyed()) {
    if (appUrl) createWindow(appUrl)
    return
  }
  // Each state takes one native action: `show()` already focuses and
  // `restore()` returns a minimised window to the front, so calling `focus()`
  // again afterwards only makes the window manager activate the same window
  // twice and adds a visible repaint to every reveal.
  if (window.isMinimized()) {
    window.restore()
  } else if (!window.isVisible()) {
    window.show()
  } else if (window.isFocused()) {
    window.hide()
  } else {
    window.focus()
  }
  tray?.refresh()
}

/**
 * Switching workspace hides a visible studio window, so it does not follow the
 * reader to another workspace; the shortcut or tray brings it back. A window
 * that is already hidden or minimised is left alone.
 */
function hideStudioOnWorkspaceChange() {
  const [window] = BrowserWindow.getAllWindows()
  if (!window || window.isDestroyed()) return
  if (!window.isVisible() || window.isMinimized()) return
  window.hide()
  tray?.refresh()
}

/**
 * Read `toggleWindowShortcut` from the runtime config and keep the global
 * shortcut registered to match it. A missing key or an accelerator the system
 * refuses leaves the app without one, with a warning naming what failed.
 */
function applyToggleWindowShortcut() {
  const accelerator = runtimeConfig.toggleWindowShortcut(CONFIG_FILE)
  if (accelerator === configuredToggleShortcut) {
    if (!accelerator || registeredToggleShortcut === accelerator) return { ok: true }
    return { ok: false, error: toggleShortcutError || `Could not register ${accelerator}.` }
  }
  configuredToggleShortcut = accelerator
  toggleShortcutError = ""
  if (registeredToggleShortcut) {
    globalShortcut.unregister(registeredToggleShortcut)
    registeredToggleShortcut = ""
  }
  if (!accelerator) return { ok: true }
  try {
    if (!globalShortcut.register(accelerator, toggleStudioWindow)) {
      toggleShortcutError = `Could not register ${accelerator}. It may already be in use by another application, or not available in the current keyboard layout.`
      console.warn(`[main] ${toggleShortcutError}`)
      return { ok: false, error: toggleShortcutError }
    }
    registeredToggleShortcut = accelerator
    console.log(`[main] toggle-window shortcut ${accelerator}`)
    return { ok: true }
  } catch (error) {
    const detail = error?.message ?? String(error)
    toggleShortcutError = `Could not register ${accelerator}: ${detail}`
    console.warn(`[main] ${toggleShortcutError}`)
    return { ok: false, error: toggleShortcutError }
  }
}

/**
 * Write the shortcut from the settings dialog and register it immediately. A
 * shortcut the system refuses is rolled back in the config file, so a failed
 * attempt leaves both the file and the running app on the previous working key.
 */
function setToggleWindowShortcut(accelerator) {
  const previous = runtimeConfig.toggleWindowShortcut(CONFIG_FILE)
  const next = typeof accelerator === "string" ? accelerator.trim() : ""
  if (next === previous) {
    const applied = applyToggleWindowShortcut()
    return applied.ok ? { ok: true } : { ok: false, error: applied.error }
  }
  const write = runtimeConfig.setToggleWindowShortcut(CONFIG_FILE, next)
  if (!write.ok) return write
  const applied = applyToggleWindowShortcut()
  if (!applied.ok) {
    runtimeConfig.setToggleWindowShortcut(CONFIG_FILE, previous)
    applyToggleWindowShortcut()
    return { ok: false, error: applied.error }
  }
  return { ok: true }
}

/**
 * A `/focus` request names a conversation that already exists: raise the window
 * and let the renderer open it, the same way a notification click does. The
 * window is raised before the request goes out, so the conversation is on screen
 * rather than opened behind another application.
 */
function focusSession(sessionID) {
  const [window] = BrowserWindow.getAllWindows()
  if (!window || window.isDestroyed()) return
  raiseWindow(window)
  window.webContents.send("attention:focus-session", sessionID)
}

/**
 * Saved window geometry lives beside the other per-user data so the window
 * reopens where the user left it. The renderer drives its own resize drags
 * through `window:set-bounds`, which the main process sees as ordinary
 * resize/move events, so a single listener here covers every path that can
 * change the geometry.
 */
function windowStateFile() {
  return path.join(app.getPath("userData"), "window-state.json")
}

function loadWindowState() {
  try {
    const state = JSON.parse(fs.readFileSync(windowStateFile(), "utf8"))
    return state && typeof state === "object" ? state : null
  } catch {
    // Missing or unreadable state is the normal first-run case, not an error.
    return null
  }
}

function saveWindowState(state) {
  try {
    fs.mkdirSync(path.dirname(windowStateFile()), { recursive: true })
    fs.writeFileSync(windowStateFile(), JSON.stringify(state))
  } catch (error) {
    console.warn("[main] could not save window state:", error?.message ?? error)
  }
}

/**
 * Keep only a geometry that is finite and still overlaps a connected display.
 * A window restored onto a monitor that is no longer attached would otherwise
 * open off-screen, out of reach.
 */
function usableBounds(state) {
  if (!state) return null
  const { x, y, width, height } = state
  if (![x, y, width, height].every((value) => Number.isFinite(value))) return null
  if (width < 1 || height < 1) return null
  const onScreen = screen.getAllDisplays().some((display) => {
    const area = display.workArea
    return (
      x < area.x + area.width &&
      x + width > area.x &&
      y < area.y + area.height &&
      y + height > area.y
    )
  })
  return onScreen ? { x, y, width, height } : null
}

/** Persist geometry on every change, debounced so a drag writes once. */
function trackWindowState(window) {
  let timer = null
  const persist = () => {
    if (window.isDestroyed()) return
    // `getNormalBounds` reports the restored geometry even while maximized, so
    // the maximized flag and the size to fall back to are both preserved.
    saveWindowState({ ...window.getNormalBounds(), maximized: window.isMaximized() })
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(persist, 400)
  }
  for (const event of ["resize", "move", "maximize", "unmaximize"]) {
    window.on(event, schedule)
  }
  window.on("close", () => {
    clearTimeout(timer)
    persist()
  })
}

/**
 * Read the app icon, reporting a missing or unreadable asset instead of
 * quietly starting with no icon.
 */
function loadIcon() {
  if (!fs.existsSync(ICON)) {
    console.warn(`[main] app icon not found at ${ICON}; run "npm run icon"`)
    return null
  }
  const image = nativeImage.createFromPath(ICON)
  if (image.isEmpty()) {
    console.warn(`[main] could not read the app icon at ${ICON}`)
    return null
  }
  const { width, height } = image.getSize()
  console.log(`[main] app icon ${width}×${height} from ${ICON}`)
  return image
}

const ICON_IMAGE = loadIcon()

/** The window a renderer message came from. */
function senderWindow(event) {
  return BrowserWindow.fromWebContents(event.sender)
}

/**
 * A fresh blank tab in the system's browser, brought to the front.
 *
 * `about:blank` is what a new tab is when no page is named, and the system's own
 * opener is what puts it in the browser that is already running: Chrome hands
 * the request to the live instance, which opens the tab and raises its window
 * rather than starting a second browser. The spawn is detached — the tab
 * outlives this call, and a browser that has to start must not keep the app
 * alive — and its output is discarded, since nothing waits on it.
 */
function openBrowserTab() {
  const url = "about:blank"
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]]
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true })
    child.on("error", (error) => console.error(`[main] could not open a browser tab: ${error.message}`))
    child.unref()
  } catch (error) {
    console.error("[main] could not open a browser tab:", error)
  }
}

/**
 * Install the application menu.
 *
 * The window is chromeless, so there is no menu bar to show: on Linux and
 * Windows the menu is removed outright, which is also what stops a bare Alt
 * press from pulling a menu bar down over the UI. macOS keeps a minimal menu
 * because its system menu bar carries the standard editing and window
 * shortcuts — without it Cmd+C/V/W/Q would stop working.
 */
function setupMenu() {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null)
    return
  }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      { role: "windowMenu" },
    ]),
  )
}

/** Register the git IPC surface consumed by the preload bridge. */
function registerIpc() {
  ipcMain.handle("git:repo", (_event, dir) => git.repoInfo(dir))
  ipcMain.handle("git:status", (_event, dir) => git.status(dir))
  // A project folder that is not itself a repository, grouped by the
  // repositories directly under it.
  ipcMain.handle("git:subrepos", (_event, dir) => git.subrepos(dir))
  ipcMain.handle("git:diff", (_event, payload) => git.diff(payload?.dir, payload ?? {}))
  ipcMain.handle("git:stage", (_event, payload) => git.stage(payload?.dir, payload?.path))
  ipcMain.handle("git:unstage", (_event, payload) => git.unstage(payload?.dir, payload?.path))

  // Workspace files, for the file quick-open — and for a file a reply links to,
  // which may sit outside the project.
  ipcMain.handle("files:list", (_event, dir) => files.list(dir))
  ipcMain.handle("files:read", (_event, payload) => files.read(payload?.dir, payload?.path))
  // A file the view draws rather than lists: an image, a sound, a video.
  ipcMain.handle("files:preview", (_event, payload) => files.preview(payload?.dir, payload?.path))
  // Open a file a reply links with the system default application (xdg-open on
  // Linux), resolved against the project when the link is relative.
  ipcMain.handle("files:open", async (_event, payload) => {
    const target = await files.openTarget(payload?.dir, payload?.path)
    if (!target.ok) return target
    const error = await shell.openPath(target.path)
    return error ? { ok: false, error } : { ok: true, path: target.path }
  })
  // An image a reply points at by absolute path, for the thread to show.
  ipcMain.handle("files:image", (_event, absolute) => files.image(absolute))

  // The runtime config file: the sidebar reads and writes `hideProjects` and
  // `privateProjects` here, because a browser page cannot write the file the
  // static server serves.
  ipcMain.handle("config:hidden-projects", () => runtimeConfig.hiddenProjects(CONFIG_FILE))
  ipcMain.handle("config:set-hidden-projects", (_event, patterns) =>
    runtimeConfig.setHiddenProjects(CONFIG_FILE, patterns),
  )
  ipcMain.handle("config:private-projects", () => runtimeConfig.privateProjects(CONFIG_FILE))
  ipcMain.handle("config:set-private-projects", (_event, patterns) =>
    runtimeConfig.setPrivateProjects(CONFIG_FILE, patterns),
  )
  ipcMain.handle("config:toggle-window-shortcut", () => runtimeConfig.toggleWindowShortcut(CONFIG_FILE))
  ipcMain.handle("config:set-toggle-window-shortcut", (_event, accelerator) =>
    setToggleWindowShortcut(accelerator),
  )

  // Deleting a project has no HTTP API, so the main process removes it from
  // opencode's own database. Local servers only: the database is on this machine.
  ipcMain.handle("opencode:delete-project", (_event, projectID) => opencodeDb.deleteProject(projectID))

  // Regenerate a conversation subject on demand. The renderer supplies the
  // compacted material; only the main process reads the provider credential
  // and talks to the title model.
  ipcMain.handle("titles:generate", async (_event, payload) => {
    try {
      const currentTitle = typeof payload?.currentTitle === "string" ? payload.currentTitle.slice(0, 200) : ""
      const firstPrompt = typeof payload?.firstPrompt === "string" ? payload.firstPrompt.slice(0, 4000) : ""
      const transcript = typeof payload?.transcript === "string" ? payload.transcript.slice(0, 20000) : ""
      if (!transcript.trim() && !firstPrompt.trim()) {
        return { ok: false, error: "There is not enough conversation to title yet." }
      }
      const moduleUrl = pathToFileURL(path.join(ROOT, "scripts", "session-title.mjs")).href
      const { generateTitle } = await import(moduleUrl)
      const result = await generateTitle({
        currentTitle,
        firstPrompt,
        transcript,
        readyGate: false,
      })
      if (!result?.title) return { ok: false, error: "The title model returned no usable title." }
      return { ok: true, title: result.title }
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) }
    }
  })

  // The native folder picker behind the sidebar's "Add project". Only the main
  // process can open an OS dialog; the renderer gets back the chosen path or null.
  ipcMain.handle("dialog:pick-directory", async (event, options) => {
    const window = senderWindow(event)
    const settings = {
      title: typeof options?.title === "string" ? options.title : "Add project",
      buttonLabel: typeof options?.buttonLabel === "string" ? options.buttonLabel : undefined,
      // `createDirectory` is macOS-only and simply ignored elsewhere.
      properties: ["openDirectory", "createDirectory"],
    }
    const result = window
      ? await dialog.showOpenDialog(window, settings)
      : await dialog.showOpenDialog(settings)
    if (result.canceled || !result.filePaths?.length) return null
    return result.filePaths[0]
  })

  // Window controls for the chromeless frame.
  ipcMain.handle("window:minimize", (event) => {
    senderWindow(event)?.minimize()
  })
  ipcMain.handle("window:toggle-maximize", (event) => {
    const window = senderWindow(event)
    if (!window) return
    // The window manager applies maximize/unmaximize asynchronously, so
    // `isMaximized()` read straight afterwards is stale. The renderer follows
    // the maximize/unmaximize events instead of a return value.
    if (window.isMaximized()) window.unmaximize()
    else window.maximize()
  })
  ipcMain.handle("window:close", (event) => {
    senderWindow(event)?.close()
  })
  ipcMain.handle("window:is-maximized", (event) => senderWindow(event)?.isMaximized() ?? false)
  ipcMain.handle("window:bounds", (event) => {
    const window = senderWindow(event)
    if (!window) return null
    const [minWidth, minHeight] = window.getMinimumSize()
    return { ...window.getBounds(), minWidth, minHeight }
  })
  /**
   * Cursor position in the same DIP space as `getBounds()`, for the renderer's
   * resize grips. The renderer cannot use `MouseEvent.screenX` for this: when a
   * drag moves the window, the window-relative coordinate system moves with it,
   * so the deltas feed back and the resize runs away.
   */
  ipcMain.handle("window:cursor-point", () => screen.getCursorScreenPoint())
  // Used by the renderer's own resize grips: a frameless window has no frame for
  // the window manager to grab on Linux, so the renderer drives the geometry.
  ipcMain.handle("window:set-bounds", (event, bounds) => {
    const window = senderWindow(event)
    if (!window || window.isDestroyed() || !bounds) return
    const [minWidth, minHeight] = window.getMinimumSize()
    window.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(minWidth, Math.round(bounds.width)),
      height: Math.max(minHeight, Math.round(bounds.height)),
    })
  })

  ipcMain.handle("shell:reveal", (_event, target) => {
    if (typeof target === "string" && target) shell.showItemInFolder(target)
  })
  ipcMain.handle("shell:open-new-tab", () => openBrowserTab())
  ipcMain.handle("shell:open-external", (_event, url) => {
    // Only ever hand http(s) URLs to the OS browser.
    if (typeof url === "string" && /^https?:\/\//i.test(url)) return shell.openExternal(url)
  })
  ipcMain.handle("shell:open-path", (_event, target) => {
    if (typeof target === "string" && target) return shell.openPath(target)
  })

  // The renderer decides when a conversation is worth interrupting for; the
  // notification itself is native.
  ipcMain.handle("attention:notify", (_event, payload) => notifier?.notify(payload))

  // A renderer that has just started asks for the web chat picture, so a reload
  // does not blank the web chat section until the next heartbeat. The push and the pull use
  // different channels: an `invoke` reply is not something `on` can hear.
  ipcMain.handle("webchat:status-current", () => statusServer?.snapshot() ?? { clients: [] })

  // The starred models live in the window's localStorage, so the window pushes
  // them for the endpoint to hold: the launcher reads them from there to offer
  // its `model:` tag. Sent rather than invoked — nothing in the window waits on
  // the endpoint accepting it.
  ipcMain.on("studio:models", (event, payload) => {
    if (senderWindow(event)) statusServer?.publishModels(payload)
  })
  // The renderer answers a handed-off conversation with the session it created,
  // which is what lets the loopback `/handoff` reply carry that session id.
  ipcMain.on("studio:handoff-result", (event, payload) => {
    if (!senderWindow(event)) return
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : ""
    const pending = pendingHandoffs.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    pendingHandoffs.delete(requestId)
    const sessionID = typeof payload.sessionID === "string" ? payload.sessionID : ""
    const error = typeof payload.error === "string" && payload.error ? payload.error : undefined
    if (isSessionID(sessionID)) pending.resolve({ sessionID, warning: error })
    else pending.resolve({ error: error ?? "The conversation could not be created." })
  })

  ipcMain.handle("app:info", () => ({
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    gitAvailable: true,
    /** False on the chromeless platforms, where the menu is removed outright. */
    menu: Boolean(Menu.getApplicationMenu()),
    desktop: true,
  }))
}

async function capture(window) {
  try {
    const image = await window.webContents.capturePage()
    fs.mkdirSync(path.dirname(CAPTURE_PATH), { recursive: true })
    fs.writeFileSync(CAPTURE_PATH, image.toPNG())
    console.log(`[main] screenshot written to ${CAPTURE_PATH}`)
  } catch (error) {
    console.error("[main] capture failed:", error)
  }
  app.quit()
}

/** Whether two URLs share an origin; anything unparseable counts as foreign. */
function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

function createWindow(url) {
  const saved = CAPTURE_PATH ? null : loadWindowState()
  const bounds = usableBounds(saved)
  const window = new BrowserWindow({
    width: bounds?.width ?? DEFAULT_WIDTH,
    height: bounds?.height ?? DEFAULT_HEIGHT,
    // Only restore the position once it is known to sit on a live display.
    ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
    // Narrow enough to shrink past the left sidebar's 720px collapse
    // breakpoint and down to a phone-width reading column.
    minWidth: 360,
    minHeight: 560,
    backgroundColor: BACKGROUND,
    title: "OpenCode Projects Studio",
    show: !CAPTURE_PATH,
    // Chromeless: no OS title bar, so the app's own header is the top of the
    // window. The renderer draws the window controls and marks the header
    // strips as drag regions.
    frame: false,
    // Window and taskbar icon (Windows/Linux). macOS takes the dock icon below,
    // since `icon` is ignored there.
    icon: ICON_IMAGE ?? undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // The attention chime must be able to sound without a click first: this is
      // a desktop app, not a page that has to earn playback.
      autoplayPolicy: "no-user-gesture-required",
    },
  })

  // Links the app cannot render itself (share URLs, docs) go to the OS browser.
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) void shell.openExternal(target)
    return { action: "deny" }
  })

  /**
   * A plain left click on a link, which arrives as `will-navigate`, would
   * replace the app with the page. The app has no page of its own to navigate
   * to, so an external link is sent to the OS browser instead — the destination a
   * middle click already reaches through the handler above.
   *
   * A reload arrives here too, with the app's own URL, so same-origin
   * navigations are left alone; that keeps the reload the dev server and the
   * user's own `Ctrl`+`R` ask for working.
   */
  window.webContents.on("will-navigate", (event, target) => {
    if (!/^https?:\/\//i.test(target)) return
    if (sameOrigin(target, window.webContents.getURL())) return
    event.preventDefault()
    void shell.openExternal(target)
  })

  window.webContents.on("did-fail-load", (_event, code, description, validatedURL) => {
    console.error(`[main] failed to load ${validatedURL}: ${description} (${code})`)
  })

  // The renderer's maximize button needs to know which way the window is going,
  // because a frameless window has no system control to observe.
  for (const event of ["maximize", "unmaximize"]) {
    window.on(event, () => {
      if (!window.isDestroyed()) window.webContents.send("window:maximized-changed", window.isMaximized())
    })
  }
  // The tray menu's Show/Hide label follows the window's actual state.
  for (const event of ["show", "hide", "focus", "blur", "minimize", "restore"]) {
    window.on(event, () => tray?.refresh())
  }

  if (CAPTURE_PATH) {
    window.webContents.once("did-finish-load", () => {
      setTimeout(() => void capture(window), CAPTURE_DELAY_MS)
    })
  } else {
    // Restore the maximized state only after `show`, so the window does not
    // flash at its normal size first.
    trackWindowState(window)
    if (saved?.maximized) window.maximize()
  }

  void window.loadURL(url)
  return window
}

app.setName("OpenCode Projects Studio")

// Single instance: a second launch focuses the existing window.
if (!app.requestSingleInstanceLock() && !CAPTURE_PATH) {
  // The running instance brings its window forward through its `second-instance`
  // handler. Say so out loud: quitting here silently makes a launch look like it
  // did nothing at all.
  console.log("[main] another instance is already running; asking it to come forward and exiting")
  app.quit()
} else {
  registerIpc()

  app.on("second-instance", () => {
    const [window] = BrowserWindow.getAllWindows()
    if (window) raiseWindow(window)
  })

  app.whenReady().then(async () => {
    setupMenu()
    applyToggleWindowShortcut()
    fs.watchFile(CONFIG_FILE, { interval: TOGGLE_SHORTCUT_POLL_MS }, onToggleShortcutConfigChange)

    // A long-lived AudioContext does not survive a system resume: the audio
    // device is re-enumerated underneath it, and the renderer's chime goes
    // silent while still reporting "running". Tell the renderer to rebuild it.
    powerMonitor.on("resume", () => {
      for (const target of BrowserWindow.getAllWindows()) {
        if (!target.isDestroyed()) target.webContents.send("audio:reset")
      }
    })

    // The web chat app reports here, and the renderer decides what its section
    // says, so the two are joined by a push in one direction and a pull in the
    // other.
    statusServer = createStatusServer()
    detachStatus = statusServer.onChange((picture) => broadcastStatus(picture))
    detachHandoff = statusServer.onHandoff((request) => handOff(request))
    detachFocus = statusServer.onFocus((sessionID) => focusSession(sessionID))
    await statusServer.start()

    // The Google Photos picker's loopback listener. It lives in this process, so
    // it is up exactly as long as the Studio is; a failure (say, an older broker
    // still holding the port) disables the picker, not the app.
    try {
      await photosBroker.start()
    } catch (error) {
      const detail =
        error?.code === "EADDRINUSE"
          ? `port ${photosBroker.PORT} is already in use; the picker will use whatever answers there`
          : (error?.message ?? error)
      console.warn(`[photos] broker not started: ${detail}`)
    }

    // Conversation content search: the hybrid index over opencode's own
    // database, in a process of its own. Building and keeping that index —
    // tens of thousands of messages read, parsed, embedded and written — must
    // never compete with the window for the thread that draws it, and a
    // utility process is the isolation the main process cannot give itself.
    // The window does not wait for it: search is a feature that comes up
    // underneath, and the page says when it has.
    //
    // A host that dies leaves search off for the rest of the session, with
    // nothing on screen but a fallback that looks like "no such conversation",
    // so an exit is retried a couple of times before the service is given up on
    // for this run.
    let searchAttempts = 0
    const startSearchHost = () => {
      searchAttempts++
      try {
        searchHost = utilityProcess.fork(path.join(__dirname, "search-host.cjs"), [], {
          env: {
            ...process.env,
            SEARCH_DB: process.env.SEARCH_DB || path.join(app.getPath("userData"), "search.db"),
            // The opencode database this app already resolves for its own queries
            // (OPENCODE_DB and channel builds included); SEARCH_SOURCES still wins
            // when it is set.
            SEARCH_SOURCES: process.env.SEARCH_SOURCES || `opencode=${opencodeDb.databaseFile()}`,
            // The same runtime config the sidebar writes: the service reads
            // `privateProjects` from it on every request, so a project marked
            // private stops being searchable without restarting anything.
            SEARCH_CONFIG: process.env.SEARCH_CONFIG || CONFIG_FILE,
          },
          stdio: "inherit",
        })
        searchHost.on("exit", (code) => {
          searchHost = null
          if (searchQuitting) return
          console.warn(`[search] host exited with code ${code}`)
          if (searchAttempts >= 3) {
            console.warn("[search] host keeps failing; search is off for this run")
            return
          }
          searchRetry = setTimeout(startSearchHost, 2000 * searchAttempts)
        })
      } catch (error) {
        console.warn(`[search] host not started: ${error?.message ?? error}`)
      }
    }
    startSearchHost()

    let url = DEV_URL
    if (!url) {
      if (!fs.existsSync(path.join(DIST, "index.html"))) {
        console.error(`[main] no build found at ${DIST}. Run "npm run build" first.`)
        app.exit(1)
        return
      }
      const port = await startStaticServer(DIST, undefined, {
        "/photos-api": `http://127.0.0.1:${process.env.PHOTOS_BROKER_PORT || 4174}`,
        "/search-api": `http://127.0.0.1:${SEARCH_PORT}`,
      })
      url = `http://127.0.0.1:${port}/`
    }
    // The panel's tile click may have started us on a conversation. The renderer
    // reads `session` from the URL (src/utils/url.ts), so it opens on the first
    // paint instead of on the project's newest chat. A window re-created later
    // (macOS `activate`) gets the plain URL: that hand-off was for the first run.
    let initialUrl = url
    if (isSessionID(OPEN_SESSION)) {
      initialUrl += (url.includes("?") ? "&" : "?") + "session=" + encodeURIComponent(OPEN_SESSION)
      console.log(`[main] opening session ${OPEN_SESSION} on the first load`)
    }
    console.log(`[main] loading ${initialUrl}`)
    appUrl = url

    // macOS ignores the window `icon` option; the dock icon is set separately.
    if (process.platform === "darwin" && app.dock && ICON_IMAGE) app.dock.setIcon(ICON_IMAGE)

    createWindow(initialUrl)

    // The tray keeps the hidden studio reachable: the same reveal/hide action
    // as the global shortcut, plus Quit. A desktop without a tray host logs a
    // warning and carries on without one.
    try {
      const base = fs.existsSync(TRAY_ICON) ? TRAY_ICON : ICON
      tray = createAppTray({
        iconPath: base,
        getWindow: () => BrowserWindow.getAllWindows()[0],
        toggle: toggleStudioWindow,
        show: () => {
          const [window] = BrowserWindow.getAllWindows()
          if (window) raiseWindow(window)
          else if (appUrl) createWindow(appUrl)
        },
      })
      tray.ensure()
      console.log(`[main] tray created from ${base}`)
    } catch (error) {
      console.warn("[main] tray unavailable:", error?.message ?? error)
      tray = null
    }

    // On Linux/X11, leaving the workspace puts a visible studio away so it is
    // not carried along; the shortcut or tray brings it back where you are.
    stopWorkspaceWatch = watchWorkspaceChanges({
      onChange: () => hideStudioOnWorkspaceChange(),
    })

    // Notifications are the only native attention surface left: the window names
    // the conversation and the renderer decides when it is worth a popup. The
    // notifier resolves the window each time, so reopening one keeps it working.
    notifier = createNotifier({ getWindow: () => BrowserWindow.getAllWindows()[0] })

    app.on("activate", () => {
      const [window] = BrowserWindow.getAllWindows()
      if (window) raiseWindow(window)
      else createWindow(url)
    })
  })

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit()
  })

  app.on("will-quit", () => {
    fs.unwatchFile(CONFIG_FILE)
    globalShortcut.unregisterAll()
    registeredToggleShortcut = ""
    stopWorkspaceWatch?.()
    stopWorkspaceWatch = null
    tray?.destroy()
    tray = null
    notifier?.destroy()
    notifier = null
    detachStatus?.()
    detachStatus = null
    detachHandoff?.()
    detachHandoff = null
    detachFocus?.()
    detachFocus = null
    statusServer?.stop()
    statusServer = null
    void photosBroker.stop()
    searchQuitting = true
    if (searchRetry) {
      clearTimeout(searchRetry)
      searchRetry = null
    }
    searchHost?.kill()
    searchHost = null
  })
}
