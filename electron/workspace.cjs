/**
 * Workspace-switch watcher for Linux/X11.
 *
 * Electron exposes no workspace API, so the current desktop number is read from
 * the X root window's `_NET_CURRENT_DESKTOP` property. `xprop -spy` stays
 * connected and prints one line whenever the property changes, which gives an
 * event-driven notification without polling the display server.
 *
 * Only Linux with an X display has a watcher; elsewhere this returns a no-op
 * stop function and the rest of the app works unchanged.
 */
const { spawn } = require("node:child_process")

/** Read a desktop number out of one `xprop` output line. */
function parseDesktop(line) {
  const match = line.match(/_NET_CURRENT_DESKTOP\([^)]*\)\s*=\s*(\d+)/)
  return match ? Number(match[1]) : null
}

/**
 * Watch `_NET_CURRENT_DESKTOP` and call `onChange(next, previous)` after a real
 * switch. The first value printed is the starting workspace, not a change.
 */
function watchWorkspaceChanges({
  onChange,
  log = console,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (platform !== "linux" || !env.DISPLAY) return () => {}

  let child = null
  let current = null
  let buffer = ""

  function handleLine(line) {
    const desktop = parseDesktop(line)
    if (desktop === null) return
    if (current === null) {
      current = desktop
      return
    }
    if (desktop === current) return
    const previous = current
    current = desktop
    onChange?.(desktop, previous)
  }

  try {
    child = spawn("xprop", ["-root", "-spy", "_NET_CURRENT_DESKTOP"], {
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch (error) {
    log.warn(`[workspace] could not watch workspace switches: ${error?.message ?? error}`)
    return () => {}
  }

  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let newline = buffer.indexOf("\n")
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line) handleLine(line)
      newline = buffer.indexOf("\n")
    }
  })
  child.on("error", (error) => {
    if (error?.code === "ENOENT") {
      log.warn("[workspace] xprop not found; workspace-switch auto-hide is off")
    } else {
      log.warn(`[workspace] watcher failed: ${error?.message ?? error}`)
    }
    child = null
  })
  child.on("exit", () => {
    child = null
    buffer = ""
  })

  return () => {
    if (child) {
      const running = child
      child = null
      running.kill()
    }
  }
}

module.exports = { watchWorkspaceChanges, parseDesktop }
