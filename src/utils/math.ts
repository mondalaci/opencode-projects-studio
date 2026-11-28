/**
 * The formulas a reply writes, typeset.
 *
 * A model writes its mathematics in LaTeX — `$…$` for a formula read inside a
 * sentence, `$$…$$` for one set on a line of its own, and the same pair again as
 * `\(…\)` and `\[…\]` — but marked has no math: a `$` is a dollar sign. So an
 * answer arrived with its source on show, `$$V_H = \frac{R_H I B}{t}$$` sitting
 * between two paragraphs as if it were the sentence the reader was meant to read.
 *
 * Every spelling is claimed while the markdown is tokenized, not swept out of the
 * DOM afterwards the way a mermaid diagram is. KaTeX typesets synchronously, so a
 * formula that arrives complete in a stream keeps its place in the paragraph
 * while the rest of the answer is still being written; and the places math must
 * not reach — a fenced block, a code span — are already tokens of their own by
 * then.
 *
 * Display work is done at the block level, because marked's `breaks` turns each
 * newline of a paragraph into a `<br>`: a matrix, or an `aligned` environment,
 * spread over several lines would be broken apart before the formula was
 * recognised. Whatever does not open a line is inline.
 */

import katex from "katex"
import type { TokenizerAndRendererExtension, Tokens } from "marked"

/** A formula token: the LaTeX between the delimiters, and whether it is set apart. */
interface MathToken extends Tokens.Generic {
  text: string
  display: boolean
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

/**
 * A formula as the markup KaTeX builds it: MathML for a screen reader, and the
 * spans that draw it. The two travel together so the formula can still be copied
 * as text.
 *
 * LaTeX KaTeX refuses is left whole, delimiters and all, set as code: a formula
 * still being streamed only counts once its delimiters close, but a command
 * mistyped inside a closed pair should be readable as what went wrong rather than
 * vanish, or arrive as a line of red.
 */
function typeset(tex: string, display: boolean, raw: string): string {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: "ignore" })
  } catch {
    return `<code>${escapeHtml(raw)}</code>`
  }
}

/** The `$$ … $$` and `\[ … \]` a line opens with, alone on its lines. */
const BLOCK_DISPLAY = /^[ \t]{0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n+|$)/

/**
 * A bare environment — `\begin{align} … \end{align}` with no delimiters around
 * it, which is the other way a model sets a display formula down. The closing
 * name is the opening one, so an `aligned` inside an `align` is not mistaken for
 * the end.
 */
const BLOCK_ENVIRONMENT = /^[ \t]{0,3}(\\begin\{([a-zA-Z*]+)\}[\s\S]*?\\end\{\2\})[ \t]*(?:\n+|$)/

/** `$$ … $$` and `\[ … \]` inside a sentence: a formula set apart, mid-paragraph. */
const INLINE_DISPLAY = /^\$\$([\s\S]+?)\$\$|^\\\[([\s\S]+?)\\\]/

/** `\( … \)`, the LaTeX spelling of a formula read in the line. */
const INLINE_PAREN = /^\\\(([\s\S]+?)\\\)/

/**
 * `$ … $`, with the two rules that keep a price out of it: nothing — no space,
 * no second dollar — may touch the opening `$`, and the closing one may not be
 * followed by a digit. `$5 and $10` therefore stays a price, and so does
 * `$5–$10`, whose closing `$` runs into a number. An escaped `\$` is a character
 * of the formula rather than its end.
 */
const INLINE_DOLLAR = /^\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/

/**
 * Where in the text a formula could start, so that marked's text tokenizer stops
 * short of it instead of walking the paragraph a character at a time. The index
 * counts from the first character marked hands over.
 */
function inlineStart(src: string): number | undefined {
  const index = src.search(/\$|\\[()[\]{}]/)
  return index < 0 ? undefined : index
}

/** A display formula as a block of its own, before marked splits its lines. */
const blockMath: TokenizerAndRendererExtension = {
  name: "mathBlock",
  level: "block",
  tokenizer(src: string): MathToken | undefined {
    const delimited = BLOCK_DISPLAY.exec(src)
    if (delimited) {
      return { type: "mathBlock", raw: delimited[0], text: delimited[1] ?? delimited[2], display: true }
    }
    const environment = BLOCK_ENVIRONMENT.exec(src)
    if (!environment) return undefined
    return { type: "mathBlock", raw: environment[0], text: environment[1], display: true }
  },
  renderer(token: Tokens.Generic): string {
    const math = token as MathToken
    return typeset(math.text, true, math.raw)
  },
}

const inlineMath: TokenizerAndRendererExtension = {
  name: "mathInline",
  level: "inline",
  start: inlineStart,
  tokenizer(src: string): MathToken | undefined {
    const display = INLINE_DISPLAY.exec(src)
    if (display) {
      return { type: "mathInline", raw: display[0], text: display[1] ?? display[2], display: true }
    }
    const inline = INLINE_PAREN.exec(src) ?? INLINE_DOLLAR.exec(src)
    if (!inline) return undefined
    return { type: "mathInline", raw: inline[0], text: inline[1], display: false }
  },
  renderer(token: Tokens.Generic): string {
    const math = token as MathToken
    return typeset(math.text, math.display, math.raw)
  },
}

/** The marked extensions that teach it the two spellings of a formula. */
export function mathExtensions(): TokenizerAndRendererExtension[] {
  return [blockMath, inlineMath]
}
