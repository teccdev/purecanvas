import { DEFAULT_DESIGN_SKILL, MAX_SKILL_CHARS } from "@/lib/ai/skill"

export const DEFAULT_AI_BASE_URL = "https://openrouter.ai/api/v1"

const STORAGE_KEY = "purecanvas-ai"

export interface AiSettings {
  enabled: boolean
  mode: "free" | "byok"
  baseUrl: string
  apiKey: string
  model: string
  /** Extra design guidance appended to the system prompt. */
  skill: string
}

const DEFAULTS: AiSettings = {
  enabled: true,
  mode: "free",
  baseUrl: DEFAULT_AI_BASE_URL,
  apiKey: "",
  model: "",
  skill: DEFAULT_DESIGN_SKILL,
}

let current = readSettings()
const listeners = new Set<() => void>()
let transcript: Array<{ role: "user" | "assistant"; content: string }> = []

function readSettings(): AiSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULTS }
    const parsed = JSON.parse(raw) as Partial<AiSettings>
    return {
      enabled: parsed.enabled !== false,
      mode: parsed.mode === "byok" ? "byok" : "free",
      baseUrl: typeof parsed.baseUrl === "string" && parsed.baseUrl.trim() ? parsed.baseUrl.trim() : DEFAULTS.baseUrl,
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
      model: typeof parsed.model === "string" ? parsed.model : "",
      skill:
        typeof parsed.skill === "string"
          ? parsed.skill.slice(0, MAX_SKILL_CHARS)
          : DEFAULTS.skill,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

export function getAiSettings(): AiSettings {
  return current
}

export function setAiSettings(patch: Partial<AiSettings>): void {
  const next = { ...current, ...patch }
  if (next.mode !== "byok") next.mode = "free"
  if (typeof next.skill === "string") next.skill = next.skill.slice(0, MAX_SKILL_CHARS)
  if (!next.enabled) transcript = []
  current = next
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable */
  }
  for (const listener of listeners) listener()
}

export function subscribeAiSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function aiTranscript(): Array<{ role: "user" | "assistant"; content: string }> {
  return transcript
}

export function pushAiTurn(role: "user" | "assistant", content: string): void {
  transcript = [...transcript, { role, content: content.slice(0, 8000) }].slice(-6)
}

export function clearAiTranscript(): void {
  transcript = []
}
