import type { AssistantMessage, AssistantToolBlock, SessionMessage } from "@/api/types"
import { carriedPictures, drawnBlocks, drawnPictures, readableBlock } from "./blocks"
import { isQuestionAnswer } from "./question"

/**
 * A turn whose steps are collapsed, and what there is behind the summary line.
 *
 * A turn is everything between two prompts: the steps the model took to answer
 * the newer one. The steps that are collapsed are not lost — the summary line
 * opens them again, in the order they happened — but they are not drawn until
 * they are asked for. The exception is the turn that is still running: the
 * calls and thinking it has not written over yet stay on screen, because that
 * is the work the reader is watching. Once a turn is over, every step it took
 * folds away, including work that followed its last text block and a turn that
 * never wrote a reply at all — the summary line still says what is behind it.
 */
export interface CollapsedTurn {
  /** The prompt that opened the turn, or its first reply when it was not prompted. */
  key: string
  /** The first message with a folded step in it: where the summary line is drawn. */
  anchor: string
  /** How many tool calls are collapsed. */
  tools: number
  /** How many reasoning blocks are collapsed. */
  thoughts: number
  /**
   * Picture cards each message must not draw, by message id.
   *
   * A picture a tool returned is content while it is the only place that picture
   * is. Once the reply draws the same picture, or a later call brings it back a
   * second time — the model reading a file it just edited, again and again — the
   * cards behind it are repetitions, and they fold with the steps they belong to.
   * A message consults this to know which of its cards those are. The card's
   * index among the message's drawn blocks rather than the card itself, because a
   * drawn block is not always the block it came from: two pieces of reasoning the
   * server split apart are drawn as one, and the drawn array is what is walked.
   */
  hidden: Map<string, Set<number>>
  /**
   * Steps each message must keep drawing, by message id.
   *
   * The turn folds what it has written over, and what it has not written over yet
   * stays as it is: the calls and thinking of the step in progress while the turn
   * is still running. Readable content — a text reply, a picture or draft, a
   * question or approval card — is the line the turn draws under a step's work;
   * everything after the last one is the work the next content has not covered
   * yet. Held by index among the message's drawn blocks, for the reason `hidden`
   * is.
   */
  trailing: Map<string, Set<number>>
}

/** "3 tool calls", "1 reasoning block", "2 tool calls, 1 reasoning block". */
export function stepSummary(turn: CollapsedTurn): string {
  const parts: string[] = []
  if (turn.tools) parts.push(`${turn.tools} tool call${turn.tools === 1 ? "" : "s"}`)
  if (turn.thoughts) parts.push(`${turn.thoughts} reasoning block${turn.thoughts === 1 ? "" : "s"}`)
  return parts.join(", ")
}

/**
 * Which messages of a conversation the compact view collapses.
 *
 * Keyed by assistant message id — an entry is present for every message of a
 * collapsed turn, so a caller can ask each message whether it is compacted
 * without knowing where the turns begin. The entry's `anchor` names the one
 * message the summary line belongs before.
 *
 * A finished turn folds every step it took, even when it never wrote anything to
 * read — a turn stopped mid-step or one whose next prompt arrived while it was
 * still working is a summary line over its steps like any other. A running turn
 * is the exception: until it has produced something to read, its steps are the
 * only sign of what is happening, so they are drawn as usual.
 *
 * While the turn runs, what folds is only the steps it has written over:
 * readable content — a text reply, a picture or draft, a question or approval
 * card — is the line drawn under the work that produced it, so the steps before
 * the turn's last readable block fold behind the summary line while the ones
 * after it — the step the turn is in the middle of — keep drawing until the next
 * content arrives to cover them. That is what a reader watching a turn sees:
 * "Step 1 — restore the prices", the calls doing it, and then the text of step
 * 2, at which point the calls of step 1 fold away above. A running turn that has
 * produced a picture or a draft with no text yet folds the steps before it, and
 * the thinking and calls it does afterwards stay in view the same way. Once
 * `running` is false every step is covered, so a stopped turn's last thoughts do
 * not stay on screen merely because no content followed them.
 *
 * `key` is the prompt that opened the turn, which is what an expanded turn is
 * remembered by, so a re-render does not fold it again. An answer typed into a
 * question is drawn as a prompt but does not open a turn: the model asked
 * mid-turn and carried on from the reply.
 */
export function collapsedTurns(
  messages: SessionMessage[],
  compact: boolean,
  running = false,
): Map<string, CollapsedTurn> {
  const turns = new Map<string, CollapsedTurn>()
  if (!compact) return turns

  interface InProgress {
    key: string
    ids: string[]
    digests: Digest[]
  }

  let openedBy: string | null = null
  let turn: InProgress | null = null

  /**
   * File the turn away if it has something to hide behind a summary line.
   *
   * What is hidden is decided here rather than message by message, because the
   * pictures of a turn are not a message's own business: whether a card repeats
   * one depends on the reply that may draw it, which can be several messages
   * further on. The digests are still computed once per message and cached, so
   * the walk costs the turns' counts, not their text.
   */
  function close(live = false) {
    const current = turn
    turn = null
    if (!current) return
    const { key, ids, digests } = current

    /** Every picture the turn's own text draws, wherever in the turn it is. */
    const drawn = new Set<string>()
    for (const digest of digests) for (const name of digest.drawn) drawn.add(name)

    /**
     * The last card to carry each picture, by the ordinal of the card in the
     * turn. A picture read once and then read again is the same picture; the
     * last look at it is the one that matches what the turn settled on.
     */
    const last = new Map<string, number>()
    let ordinal = 0
    for (const digest of digests) {
      for (const card of digest.pictures) {
        for (const name of card.pictures) last.set(name, ordinal)
        ordinal++
      }
    }

    /**
     * The last message the turn has content in.
     *
     * The steps up to here are the ones a readable block covers, and they fold;
     * while the turn is still running, everything after is the step in progress,
     * drawn until the next content arrives. `-1` is a turn that has nothing
     * readable yet: it has no such boundary, so a running turn keeps its steps
     * drawn as usual, and a finished one folds them all behind its summary line.
     */
    let wroteAt = -1
    for (let index = 0; index < digests.length; index++) {
      if (digests[index].written > 0) wroteAt = index
    }

    const hidden = new Map<string, Set<number>>()
    const trailing = new Map<string, Set<number>>()
    let anchor: string | null = null
    let tools = 0
    let thoughts = 0
    let readable = false

    ordinal = 0
    for (let index = 0; index < digests.length; index++) {
      const digest = digests[index]
      const id = ids[index]
      readable = readable || digest.readable
      let hides = false
      for (const step of digest.steps) {
        // A step is covered once the turn is over, or — while it is still
        // running — once a readable block of a later message follows it, or one
        // further down its own message. As long as it is not, it is the work
        // being done and stays where it is.
        const covered =
          !live || wroteAt < 0 || index < wroteAt || (index === wroteAt && step.index < digest.written)
        if (!covered) {
          let kept = trailing.get(id)
          if (!kept) trailing.set(id, (kept = new Set()))
          kept.add(step.index)
          continue
        }
        if (step.kind === "reasoning") thoughts++
        else tools++
        hides = true
      }
      for (const card of digest.pictures) {
        // Folded when this card has nothing of its own to show: every picture in
        // it is either already drawn by the reply or carried again by a later
        // card. A card with one repeated picture and one of its own stays as it
        // is, so the picture no reply mentions is never lost.
        const repeated = card.pictures.every((name) => drawn.has(name) || (last.get(name) ?? -1) > ordinal)
        if (repeated) {
          tools++
          hides = true
          let cards = hidden.get(id)
          if (!cards) hidden.set(id, (cards = new Set()))
          cards.add(card.index)
        }
        ordinal++
      }
      if (hides && !anchor) anchor = id
    }

    if (anchor && (readable || !live) && (tools || thoughts)) {
      const collapsed: CollapsedTurn = { key, anchor, tools, thoughts, hidden, trailing }
      for (const id of ids) turns.set(id, collapsed)
    }
  }

  for (const message of messages) {
    if (message.type === "user") {
      // An answer woven out of a question is drawn as a prompt, but it did not
      // open a turn: the model asked mid-turn and carried on from the reply, so
      // the steps after it belong to the turn whose steps it interrupted.
      if (isQuestionAnswer(message)) continue
      close()
      openedBy = message.id
      continue
    }
    if (message.type !== "assistant") continue
    if (!turn) {
      turn = { key: openedBy ?? message.id, ids: [], digests: [] }
    }
    turn.ids.push(message.id)
    turn.digests.push(digest(message))
  }
  close(running)
  return turns
}

/**
 * What one message contributes to its turn, remembered per message object.
 *
 * Every message but the one being written keeps both its object and its
 * contents, so the digest of each is computed once and looked up after that
 * instead of splitting and joining every block of every turn again for each
 * token that arrives. The one being written is the exception: the store appends
 * to its blocks in place, so the object outlives its contents and the digest has
 * to notice that it grew.
 */
interface Digest {
  /** Each foldable step, and its index among the message's drawn blocks. */
  steps: { index: number; kind: "reasoning" | "tool" }[]
  readable: boolean
  /** Pictures the message's own text draws, by name. */
  drawn: string[]
  /** Each picture-carrying card, with what it carries and where it sits. */
  pictures: { index: number; pictures: string[] }[]
  /**
   * How many of the message's drawn blocks sit at or before its last readable
   * block: where its content ends, and so which of its steps that content covers.
   */
  written: number
}

interface Cached {
  /** What the message held when its digest was computed. */
  shape: number[]
  digest: Digest
}

const digests = new WeakMap<AssistantMessage, Cached>()

const STATUS_RANK: Record<AssistantToolBlock["state"]["status"], number> = {
  streaming: 0,
  running: 1,
  completed: 2,
  error: 3,
}

/**
 * What the message held, as numbers cheap enough to re-read on every token.
 *
 * The store writes the message being streamed in place — a delta appends to the
 * text block's own string, a tool's state is replaced on the block — so the
 * object a digest is cached under outlives its contents. That message is the
 * only one that can change between two walks, and this is what catches it: a
 * turn whose reply has started must fold the steps it wrote over the moment the
 * text arrives, which the stale digest of a turn drawn while it was still
 * thinking would otherwise never learn.
 *
 * Text is counted by its length. A tool adds its status, how many result items
 * it brought back, and the length of its streamed arguments — the things that
 * can turn its card into content: a composed draft, parsed from the arguments as
 * they stream; a picture in the result; or the call settling.
 */
function shapeOf(message: AssistantMessage): number[] {
  const shape = [message.content.length]
  for (const block of message.content) {
    if (block.type === "text") shape.push(1, block.text.length)
    else if (block.type === "reasoning") shape.push(2, block.text.length)
    else {
      const state = block.state
      shape.push(
        3,
        STATUS_RANK[state.status],
        "content" in state ? state.content?.length ?? 0 : 0,
        state.status === "streaming" ? state.input.length : 0,
      )
    }
  }
  return shape
}

/** The same numbers, in the same order. */
function sameShape(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function digest(message: AssistantMessage): Digest {
  const shape = shapeOf(message)
  const cached = digests.get(message)
  if (cached && sameShape(cached.shape, shape)) return cached.digest

  const blocks = drawnBlocks(message)
  const entry: Digest = { steps: [], readable: false, drawn: [], pictures: [], written: 0 }
  const drawn = new Set<string>()
  let lastReadable = -1
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]
    if (block.type === "text") {
      for (const name of drawnPictures(block.text)) drawn.add(name)
      lastReadable = index
      continue
    }
    if (block.type === "reasoning") {
      entry.steps.push({ index, kind: "reasoning" })
      continue
    }
    if (!readableBlock(block)) {
      entry.steps.push({ index, kind: "tool" })
      continue
    }
    lastReadable = index
    // A picture the card draws is the one thing about it worth repeating later.
    // A composed message is content of its own and carries no picture.
    const pictures = carriedPictures(block)
    if (pictures.length) entry.pictures.push({ index, pictures })
  }
  entry.drawn = [...drawn]
  entry.readable = lastReadable >= 0
  entry.written = lastReadable + 1
  digests.set(message, { shape, digest: entry })
  return entry
}
