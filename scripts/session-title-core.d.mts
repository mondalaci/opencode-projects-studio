export const DEFAULT_TITLE_MODEL: string
export function isSubstantivePrompt(text: unknown): boolean
export interface TitleMaterial {
  firstPrompt: string
  prompts: string[]
  transcript: string
}
export function titleMaterial(
  messages: unknown[],
  options?: { maxChars?: number; maxPromptChars?: number; maxReplyChars?: number },
): TitleMaterial
export function parseTitleJson(text: unknown): Record<string, unknown>
export function normalizeAssessment(raw: unknown): { adequate: boolean; waitTurns: number; reason: string }
export function normalizeGeneratedTitle(raw: unknown): string
export function openRouterModel(spec: unknown): string
export interface TitleChatMessage {
  role: "system" | "user" | "assistant"
  content: string
}
export function assessmentMessages(input: { title: string; firstPrompt: string }): TitleChatMessage[]
export function generationMessages(input: {
  currentTitle: string
  firstPrompt: string
  transcript: string
  readyGate?: boolean
}): TitleChatMessage[]
