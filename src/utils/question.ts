import type { AssistantToolBlock, SessionMessage } from "@/api/types"
import { isStop } from "./stop"

/** The id every woven answer carries, so an answer can be told from a prompt. */
const ANSWER_PREFIX = "answer-"

/** The id a typed reply gets, derived from the tool call it answers. */
function answerID(block: AssistantToolBlock, index: number): string {
  return `${ANSWER_PREFIX}${block.id}-${index}`
}

/**
 * Whether a conversation message is an answer woven out of a question tool.
 *
 * Such an answer is drawn like a prompt — it is one, in the reading order — but
 * the turn it answers did not end when it arrived: the model asked its question
 * mid-turn and carried on from the reply. The compact view asks this so an
 * answer does not split the turn whose steps it interrupted, which would leave
 * the steps after it with nothing to read and therefore unfolded.
 */
export function isQuestionAnswer(message: SessionMessage): boolean {
  return message.type === "user" && message.id.startsWith(ANSWER_PREFIX)
}

/** A reply typed into a question, ready to stand as a message of its own. */
export interface QuestionReply {
  /** Stable id derived from the tool call it answers, so it never duplicates. */
  id: string
  text: string
  /** When the answer was given, read off the tool's own clock. */
  at: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null
}

/** The labels and values a question's answer is compared against. */
function optionChoices(question: Record<string, unknown>): Set<string> {
  const choices = new Set<string>()
  const options = question.options
  if (!Array.isArray(options)) return choices
  for (const option of options) {
    const record = asRecord(option)
    if (!record) continue
    if (typeof record.label === "string") choices.add(record.label)
    if (typeof record.value === "string") choices.add(record.value)
  }
  return choices
}

function questionsOf(input: Record<string, unknown>): Record<string, unknown>[] {
  const questions = input.questions
  if (!Array.isArray(questions)) return []
  return questions.map(asRecord).filter((item): item is Record<string, unknown> => item !== null)
}

/**
 * The free-form replies a completed `question` tool call carries.
 *
 * A question is answered either by picking one of its options or by typing an
 * answer, and the server records both the same way: an array of values per
 * question, in the tool's own `metadata.answers`. The options are already shown
 * by the card that offered them, and their values read back as the option's own
 * label rather than as anything the person wrote, so only the values that match
 * no option are returned. Those are the replies that belong in the conversation
 * as messages of the person's own; the question tool card keeps the record.
 */
export function questionReplies(block: AssistantToolBlock): QuestionReply[] {
  if (block.name !== "question" || block.state.status !== "completed") return []
  const answers = block.state.metadata?.answers
  if (!Array.isArray(answers)) return []
  const questions = questionsOf(block.state.input)
  const replies: QuestionReply[] = []
  questions.forEach((question, index) => {
    const values = answers[index]
    if (!Array.isArray(values)) return
    const choices = optionChoices(question)
    const typed = values
      .filter((value): value is string => typeof value === "string" && value.trim() !== "")
      .filter((value) => !choices.has(value))
    if (!typed.length) return
    replies.push({
      id: answerID(block, index),
      text: typed.join("\n"),
      at: block.time.completed ?? block.time.created,
    })
  })
  return replies
}

/**
 * Whether a tool block is a question that has finished being asked.
 *
 * While it is still open the dock draws the live card, so the thread leaves the
 * call to `PartTool` and the two are never shown at once. Once answered or
 * withdrawn the dock drops it, and the conversation keeps the ask as its own
 * record — the widget outlives the form it was answered through.
 */
export function isFinishedQuestion(block: AssistantToolBlock): boolean {
  return block.name === "question" && (block.state.status === "completed" || block.state.status === "error")
}

/** One option of a finished question, as its card draws it. */
export interface QuestionHistoryOption {
  label: string
  description?: string
  picked: boolean
}

/** One question of a finished tool call, with what was picked. */
export interface QuestionHistoryEntry {
  /** The question as it was asked. */
  prompt: string
  /** The short heading the asker gave it, if any. */
  header?: string
  options: QuestionHistoryOption[]
  /** Answers that matched no option: typed replies, also woven in as messages. */
  typed: string[]
}

export type QuestionOutcome = "answered" | "dismissed" | "failed" | "unknown"

/** A finished `question` tool call, as the conversation draws it. */
export interface QuestionHistory {
  outcome: QuestionOutcome
  /** The server's own summary, such as "Asked 3 questions". */
  title?: string
  questions: QuestionHistoryEntry[]
  /** Why the question failed, when it did and was not merely stopped. */
  error?: string
}

/**
 * A finished `question` tool call, ready to be drawn as the card that asked it.
 *
 * The tool's own input holds the questions and its metadata the answers, so the
 * card can outlive the pending form: the dock drops a form the moment it is
 * replied to, while the conversation keeps the ask as the record of what was
 * decided. Null while the call is still open, because the dock is drawing that
 * one live.
 *
 * An answer is a list of values per question, and a picked option reads back as
 * its own label (or value), so those are what the card marks. A value matching
 * no option is a typed reply: it is already shown in the thread as a message of
 * the person's own, and is only collected here so the card knows the question
 * was answered rather than dismissed.
 */
export function questionHistory(block: AssistantToolBlock): QuestionHistory | null {
  if (!isFinishedQuestion(block)) return null
  const state = block.state
  if (state.status !== "completed" && state.status !== "error") return null

  const answers = Array.isArray(state.metadata?.answers) ? (state.metadata?.answers as unknown[]) : []
  const questions = questionsOf(state.input).map((question, index): QuestionHistoryEntry => {
    const values = Array.isArray(answers[index])
      ? (answers[index] as unknown[]).filter(
          (value): value is string => typeof value === "string" && value.trim() !== "",
        )
      : []
    const choices = optionChoices(question)
    const options: QuestionHistoryOption[] = []
    for (const raw of Array.isArray(question.options) ? question.options : []) {
      const option = asRecord(raw)
      if (!option) continue
      const value = typeof option.value === "string" ? option.value : undefined
      const label = typeof option.label === "string" ? option.label : (value ?? "")
      if (!label) continue
      options.push({
        label,
        description: typeof option.description === "string" ? option.description : undefined,
        picked: values.includes(label) || (value !== undefined && values.includes(value)),
      })
    }
    const prompt = typeof question.question === "string" ? question.question.trim() : ""
    const header = typeof question.header === "string" ? question.header.trim() : ""
    return {
      // A question asked without its own text still reads by its heading.
      prompt: prompt || header,
      header: prompt ? header || undefined : undefined,
      options,
      typed: values.filter((value) => !choices.has(value)),
    }
  })

  const answered = questions.some(
    (question) => question.options.some((option) => option.picked) || question.typed.length > 0,
  )
  const stopped = state.status === "error" && isStop(state.error)
  const error = state.status === "error" && !stopped ? state.error : null
  // A stale or missing metadata blob is not evidence of a dismissal: until the
  // server says how the ask ended, the card stays neutral rather than claiming
  // nobody answered.
  const reported = state.metadata?.dismissed === true || Array.isArray(state.metadata?.answers)
  const title = (state as { title?: unknown }).title
  return {
    outcome: error ? "failed" : answered ? "answered" : stopped || reported ? "dismissed" : "unknown",
    title: typeof title === "string" && title ? title : undefined,
    questions,
    error: error ? error.message || "The question failed." : undefined,
  }
}
