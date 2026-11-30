import type { AssistantMessage, AssistantToolBlock, SessionMessage } from "@/api/types"
import { carriedPictures, drawnBlocks, drawnPictures, readableBlock } from "./blocks"
import { isQuestionAnswer } from "./question"

/**
 * A turn whose steps are collapsed, and what there is behind the summary line.
 *
 * A turn is everything between two prompts: the steps the model took to answer
 * the newer one. The steps that are collapsed are not lost — the summary line
 * opens them again, in the order they happened — but they are not drawn until
 * they are asked for.
 */
export interface CollapsedTurn {
  /** The prompt that opened the turn, or its first reply when it was not prompted. */
  key: string
  /** The first message with a step in it: where the summary line is drawn. */
  anchor: string
  /** How many tool calls are collapsed. */
  tools: number
  /** How many reasoning blocks are collapsed. */
  thoughts: number
  /**
   * Tool cards each message must not draw, by message id.
   *
   * A picture a tool returned is content while it is the only place that picture
   * is. Once the reply draws the same picture, or a later call brings it back a
   * second time — the model reading a file it just edited, again and again — the
   * cards behind it are repetitions, and they fold with the steps they belong to.
   * A message consults this to know which of its cards those are. The cards
   * themselves rather than their pictures, because two cards in one message can
   * show the same picture and only the earlier of them is the repeat.
   */
  hidden: Map<string, Set<AssistantToolBlock>>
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
 * A turn is collapsed only once it has produced something to read. Until then
 * there is nothing to read, and the steps are the only sign of what is happening:
 * they are drawn as usual while the turn thinks and runs its tools, and fold away
 * the moment the model writes something. A turn that never writes — one that was
 * stopped while thinking — keeps its steps for the same reason.
 *
 * `key` is the prompt that opened the turn, which is what an expanded turn is
 * remembered by, so a re-render does not fold it again. An answer typed into a
 * question is drawn as a prompt but does not open a turn: the model asked
 * mid-turn and carried on from the reply.
 */
export function collapsedTurns(messages: SessionMessage[], compact: boolean): Map<string, CollapsedTurn> {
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
  function close() {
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

    const hidden = new Map<string, Set<AssistantToolBlock>>()
    let anchor: string | null = null
    let tools = 0
    let thoughts = 0
    let readable = false

    ordinal = 0
    for (let index = 0; index < digests.length; index++) {
      const digest = digests[index]
      const id = ids[index]
      tools += digest.tools
      thoughts += digest.thoughts
      readable = readable || digest.readable
      let hides = digest.tools > 0 || digest.thoughts > 0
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
          cards.add(card.block)
        }
        ordinal++
      }
      if (hides && !anchor) anchor = id
    }

    if (anchor && readable && (tools || thoughts)) {
      const collapsed: CollapsedTurn = { key, anchor, tools, thoughts, hidden }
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
  close()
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
  tools: number
  thoughts: number
  readable: boolean
  /** Pictures the message's own text draws, by name. */
  drawn: string[]
  /** Each picture-carrying tool block, with what it carries, in the order it appears. */
  pictures: { block: AssistantToolBlock; pictures: string[] }[]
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
 * turn whose reply has started must fold the moment the first text arrives,
 * which the stale digest of a turn drawn while it was still thinking would
 * otherwise never learn.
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
  const entry: Digest = { tools: 0, thoughts: 0, readable: false, drawn: [], pictures: [] }
  const drawn = new Set<string>()
  for (const block of blocks) {
    if (block.type === "text") {
      for (const name of drawnPictures(block.text)) drawn.add(name)
      continue
    }
    if (block.type === "reasoning") {
      entry.thoughts++
      continue
    }
    if (!readableBlock(block)) {
      entry.tools++
      continue
    }
    // A picture the card draws is the one thing about it worth repeating later.
    // A composed message is content of its own and carries no picture.
    const pictures = carriedPictures(block)
    if (pictures.length) entry.pictures.push({ block, pictures })
  }
  entry.drawn = [...drawn]
  entry.readable = blocks.some(readableBlock)
  digests.set(message, { shape, digest: entry })
  return entry
}
