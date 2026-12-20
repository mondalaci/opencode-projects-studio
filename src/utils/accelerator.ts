/**
 * Translation between DOM keyboard events and Electron accelerator strings.
 *
 * The settings dialog records a chord by listening for keydown and stores the
 * Electron accelerator form (`Ctrl+Alt+Space`, `Command+Shift+K`, …), so the
 * main process can feed it straight to `globalShortcut.register`. Display turns
 * those tokens into the same compact key chips the rest of the app uses.
 */

/** Keys that only change the modifier state; a chord waits for a real key. */
export const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "Super", "OS", "AltGraph", "CapsLock"])

const SPECIAL_CODES: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Comma: ",",
  Period: ".",
  Slash: "/",
  NumpadAdd: "Plus",
  NumpadSubtract: "-",
  NumpadMultiply: "*",
  NumpadDivide: "/",
  NumpadDecimal: ".",
}

function isFunctionKey(code: string): boolean {
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(code)
}

/** The key name in Electron's accelerator vocabulary, or null if unsupported. */
function acceleratorKey(event: KeyboardEvent): string | null {
  const code = event.code
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6)
  if (isFunctionKey(code)) return code
  if (SPECIAL_CODES[code]) return SPECIAL_CODES[code]
  if (code.startsWith("Media") || code.startsWith("Volume")) return code
  if (event.key.length === 1) {
    const key = event.key.toUpperCase()
    return key === "+" ? "Plus" : key
  }
  return null
}

/**
 * Build an Electron accelerator from a keydown.
 *
 * Returns null for a modifier-only press or for a chord with no real modifier
 * (except a bare function key): a global shortcut on a plain letter would take
 * that key away from every application on the desktop.
 */
export function acceleratorFromKeyboardEvent(event: KeyboardEvent, platform?: string): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null
  const key = acceleratorKey(event)
  if (!key) return null

  const hasModifier = event.ctrlKey || event.metaKey || event.altKey
  if (!hasModifier && !isFunctionKey(event.code)) return null

  const modifiers: string[] = []
  if (event.ctrlKey) modifiers.push("Ctrl")
  if (event.metaKey) modifiers.push(platform === "darwin" ? "Command" : "Super")
  if (event.altKey) modifiers.push("Alt")
  if (event.shiftKey) modifiers.push("Shift")
  return [...modifiers, key].join("+")
}

const MAC_MODIFIERS: Record<string, string> = {
  CommandOrControl: "Cmd",
  CmdOrCtrl: "Cmd",
  Command: "Cmd",
  Cmd: "Cmd",
  Control: "Ctrl",
  Ctrl: "Ctrl",
  Alt: "Alt",
  Option: "Alt",
  Shift: "Shift",
  Super: "Cmd",
  Meta: "Cmd",
}

const OTHER_MODIFIERS: Record<string, string> = {
  CommandOrControl: "Ctrl",
  CmdOrCtrl: "Ctrl",
  Command: "Cmd",
  Cmd: "Cmd",
  Control: "Ctrl",
  Ctrl: "Ctrl",
  Alt: "Alt",
  Option: "Alt",
  Shift: "Shift",
  Super: "Super",
  Meta: "Meta",
}

const KEY_LABELS: Record<string, string> = {
  Escape: "Esc",
  Return: "Enter",
  Plus: "+",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
}

/** Split an accelerator into the key chips shown in the UI. */
export function shortcutTokens(accelerator: string, platform?: string): string[] {
  const modifiers = platform === "darwin" ? MAC_MODIFIERS : OTHER_MODIFIERS
  return accelerator
    .split("+")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => modifiers[token] ?? KEY_LABELS[token] ?? token)
}
