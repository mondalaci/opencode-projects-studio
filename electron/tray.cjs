/**
 * The system tray.
 *
 * The window can be hidden by the global shortcut, so the tray keeps a way
 * back to it on the desktop. It carries the app's plain mark (`build/tray.png`)
 * and a small menu with the same reveal/hide action as the shortcut, plus Quit;
 * conversation state stays in the window's own top bar and notifications.
 *
 * Platform note: on Linux the tray is an AppIndicator, which only really
 * supports a menu — a left click opens it rather than toggling the window, and
 * `click` events may never fire. The menu therefore carries the reveal/hide
 * action so nothing is unreachable there.
 */
const { app, Menu, Tray, nativeImage } = require("electron")

function createAppTray({ iconPath, getWindow, toggle, show }) {
  let tray = null

  function inFront() {
    const window = getWindow()
    return Boolean(
      window &&
        !window.isDestroyed() &&
        window.isVisible() &&
        !window.isMinimized() &&
        window.isFocused(),
    )
  }

  function buildMenu() {
    return Menu.buildFromTemplate([
      {
        label: inFront() ? "Hide Studio" : "Show Studio",
        click: () => toggle(),
      },
      { type: "separator" },
      {
        label: "Quit OpenCode Projects Studio",
        click: () => app.quit(),
      },
    ])
  }

  /** Keep the menu's Show/Hide wording in step with the window's state. */
  function refresh() {
    if (!tray || tray.isDestroyed?.()) return
    tray.setContextMenu(buildMenu())
  }

  function ensure() {
    if (tray && !tray.isDestroyed?.()) return tray
    const image = nativeImage.createFromPath(iconPath)
    if (image.isEmpty()) console.warn(`[tray] could not read ${iconPath}; using an empty icon`)
    tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image)
    tray.setToolTip("OpenCode Projects Studio")
    // Where the platform delivers them, these make the tray a quick switcher.
    tray.on("click", () => toggle())
    tray.on("double-click", () => show())
    refresh()
    return tray
  }

  function destroy() {
    if (tray && !tray.isDestroyed?.()) tray.destroy()
    tray = null
  }

  return { ensure, refresh, destroy }
}

module.exports = { createAppTray }
