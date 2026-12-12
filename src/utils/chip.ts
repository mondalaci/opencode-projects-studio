/**
 * The colour a reply hands back, written as the chip that carries it.
 *
 * Markdown has no colour. A table that names the colours a keyboard's LEDs are
 * set to — the ISSI tuning session's `#2080FF` / `#FFE020` — had to write them
 * alongside an emoji square that only approximates the hue, and the words around
 * them read as text on the page's own ground. What the table wanted is a swatch
 * with the value on it.
 *
 * No flavour of Markdown offers one. Pandoc's bracketed spans come closest —
 * `[text]{.chip style="…"}` — but the class means nothing until a renderer says
 * so, and GitHub strips the style. So the spelling here is the studio's own,
 * and only its own: `{chip:#2080FF 180°}`, a colour and a label, which is what a
 * reader needs and all a model has to get right.
 *
 * The foreground is never the author's to choose. It is picked from the
 * background's luminance — black or white, whichever contrasts more — so a chip
 * cannot be written unreadable, and the worst case of the two still clears
 * 4.5:1. That is the whole point of the chip over coloured text: a reply about
 * colours cannot produce one that fails to show its own label.
 *
 * Anything else that looks like the call stays as written, which is what an
 * older renderer shows for it too: `{chip:…}` outside the studio is a legible
 * literal, not a swallowed paragraph.
 */

import type { TokenizerAndRendererExtension } from "marked"

/** A chip token: the colour as written, and the label to set on it. */
interface ChipToken {
  type: "chip"
  raw: string
  color: string
  label: string
}

/**
 * The colours a reply may name instead of spelling a hex.
 *
 * A prose chip — `{chip:green done}` — should not need six hex digits, so the
 * hues worth naming are here. They are saturated tones, picked to be told apart
 * from one another rather than to be the ones an LED is set to; a reply about a
 * real colour writes the real hex, which is what the tuning table does.
 */
const NAMED: Record<string, string> = {
  grey: "#6b6b6b",
  gray: "#6b6b6b",
  black: "#111111",
  white: "#ffffff",
  red: "#d92b2b",
  orange: "#e2711d",
  amber: "#e0a300",
  yellow: "#f0d000",
  lime: "#8ed13c",
  green: "#2e9e55",
  teal: "#12938a",
  cyan: "#1cc6d8",
  blue: "#2f6fdb",
  indigo: "#4b52d8",
  purple: "#a03fd0",
  magenta: "#d62a9c",
  pink: "#e75a95",
  brown: "#8a5a2b",
}

/**
 * `{chip:COLOR LABEL}`, the colour and the label separated by a space.
 *
 * The label may hold spaces and anything else up to the closing brace, but not a
 * newline: a chip is a word on a line, and a `{chip:` that never closes is a
 * brace in someone's prose rather than a chip going wrong.
 */
const CHIP = /\{chip:(#[0-9a-f]{3}|#[0-9a-f]{6}|[a-z]+)[ \t]+([^}\n]*\S)[ \t]*\}/i

/** The same pattern asked about one position, which is what a tokenizer is handed. */
const AT = new RegExp(`^${CHIP.source}`, "i")

/**
 * The three-digit hex written out as the six every other spelling uses, so the
 * palette has one shape to read: `#20f` and `#2200ff` are the same chip.
 */
function expand(hex: string): string {
  if (hex.length === 7) return hex.toLowerCase()
  const [, r, g, b] = /^#(.)(.)(.)$/.exec(hex) as RegExpExecArray
  return `#${r}${r}${g}${g}${b}${b}`
}

/** The colour a chip names, or undefined when it names nothing that is one. */
function resolveColor(color: string): string | undefined {
  if (color.startsWith("#")) return expand(color)
  return NAMED[color.toLowerCase()]
}

/**
 * A colour's relative luminance, as WCAG defines it: the channels linearised out
 * of sRGB and weighted by what the eye gives them.
 */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((at) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  const [r, g, b] = channels
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/**
 * Black or white, whichever the background contrasts more.
 *
 * The two meet at a luminance of 0.1791, where both give 4.58:1 — so whichever
 * is chosen, a chip's label clears AA on a normal-size text, on any background
 * that can be written.
 */
function ink(hex: string): string {
  const light = luminance(hex)
  const onWhite = 1.05 / (light + 0.05)
  const onBlack = (light + 0.05) / 0.05
  return onBlack >= onWhite ? "#000000" : "#ffffff"
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ESCAPES[character])
}

const chip: TokenizerAndRendererExtension = {
  name: "chip",
  level: "inline",
  start(src: string) {
    const index = src.search(/\{chip:/i)
    return index < 0 ? undefined : index
  },
  tokenizer(src: string): ChipToken | undefined {
    const match = AT.exec(src)
    if (!match) return undefined
    // A name that is not one of the palette's is prose that happens to open a
    // brace, not a chip: leaving it unmatched hands it back as the text it is.
    if (!resolveColor(match[1])) return undefined
    return { type: "chip", raw: match[0], color: match[1], label: match[2] }
  },
  renderer(token): string {
    const drawn = token as unknown as ChipToken
    const color = resolveColor(drawn.color) as string
    // `data-color` is what the chip is, kept on the element so the colour can be
    // read back without the computed style — and so the fill survives a CSS
    // engine that drops the inline style below.
    return `<span class="md-chip" data-color="${color}" style="background-color:${color};color:${ink(color)}">${escapeHtml(drawn.label)}</span>`
  },
}

/** The marked extension that draws a chip. */
export function chipExtensions(): TokenizerAndRendererExtension[] {
  return [chip]
}
