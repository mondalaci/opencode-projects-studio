/**
 * Desktop notifications.
 *
 * The renderer decides when a conversation is worth interrupting for — it holds
 * the session state and the chime policy — so this module is the thin native
 * half: it shows the popup and, on a click, brings the named conversation back.
 * Studio's own conversations are raised in this window; the web chat app's are
 * handed to the browser, which is what actually holds them.
 */
const { Notification, shell } = require("electron")

/** Show the window, raising it if it exists but is hidden or minimised. */
function raiseWindow(window) {
  if (!window || window.isDestroyed()) return
  if (!window.isVisible()) window.show()
  if (window.isMinimized()) window.restore()
  window.focus()
}

function createNotifier({ getWindow }) {
  /**
   * The notifications currently on screen.
   *
   * Electron's Notification is a thin wrapper over the platform's popup, and the
   * popup lives exactly as long as the wrapper does: when the wrapper is garbage
   * collected, the popup is closed with it. A local variable in notify() is
   * unreachable as soon as the call returns, so V8 collects it and the
   * notification vanishes a moment after it appears — the "it flashes and
   * disappears" bug. Holding each one here keeps it alive until the user
   * dismisses or clicks it; the events remove it from the set afterwards.
   */
  const live = new Set()

  return {
    /** Show a notification, and open its conversation on click. */
    notify(payload) {
      if (!Notification.isSupported()) return
      const notification = new Notification({
        title: payload?.title ?? "OpenCode Projects Studio",
        body: payload?.body ?? "",
        silent: false,
        // A permission block waits for the user however long they take, so the
        // popup must not expire on its own: the desktop's default timeout (a few
        // seconds) is what made it "flash and disappear". 'never' keeps it until
        // it is dismissed or clicked.
        timeoutType: "never",
      })
      // Keep the wrapper referenced while the popup is on screen, or the garbage
      // collector takes the popup with it (see `live`).
      live.add(notification)
      const forget = () => {
        live.delete(notification)
      }
      notification.on("close", forget)
      notification.on("failed", forget)
      notification.on("click", () => {
        forget()
        // A conversation in the web chat app belongs to the browser, so the click
        // opens it there rather than raising a window that does not hold it.
        if (payload?.url && /^https?:\/\//i.test(payload.url)) {
          void shell.openExternal(payload.url)
          return
        }
        raiseWindow(getWindow())
        const window = getWindow()
        if (payload?.sessionID && window && !window.isDestroyed()) {
          window.webContents.send("attention:focus-session", payload.sessionID)
        }
      })
      notification.show()
    },

    destroy() {
      // The popups belong to the app's lifetime: quitting takes them with it.
      for (const notification of live) {
        try {
          notification.close()
        } catch {
          /* already gone */
        }
      }
      live.clear()
    },
  }
}

module.exports = { createNotifier, raiseWindow }
