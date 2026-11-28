import { applyOps, buildSystemPrompt } from "@/lib/ai/protocol"
import { aiTranscript, getAiSettings, pushAiTurn } from "@/lib/ai/settings"

export interface ChatOutcome {
  status: string
  remaining: number | null
  ok: boolean
}

function clip(value: string, max = 280): string {
  const clean = value.replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export function parseModelReply(raw: string): { say: string; ops: unknown } | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = (fenced?.[1] ?? raw).trim()
  const start = body.indexOf("{")
  const end = body.lastIndexOf("}")
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const say = typeof record.say === "string" ? record.say : ""
    return { say, ops: record.ops ?? [] }
  } catch {
    return null
  }
}

export async function sendAiEdit(message: string): Promise<ChatOutcome> {
  const settings = getAiSettings()
  const messages = [
    { role: "system", content: buildSystemPrompt() },
    ...aiTranscript(),
    { role: "user", content: message },
  ]
  const body: Record<string, unknown> = { mode: settings.mode, messages }
  if (settings.mode === "byok") {
    body.baseUrl = settings.baseUrl
    body.apiKey = settings.apiKey
    body.model = settings.model
  }
  const response = await fetch("/api/ai/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const payload = (await response.json().catch(() => null)) as {
    content?: string
    error?: string
  } | null
  if (!response.ok || !payload) {
    return { status: payload?.error || "The assistant could not be reached.", remaining: null, ok: false }
  }
  const parsed = parseModelReply(payload.content || "")
  if (!parsed) return { status: "Couldn't read that edit.", remaining: null, ok: false }
  const result = await applyOps(parsed.ops)
  pushAiTurn("user", message)
  pushAiTurn("assistant", payload.content || "")
  const say = clip(parsed.say || (result.applied > 0 ? "Edited." : "No changes."))
  const skipped = result.errors.length > 0 ? ` ${result.errors.length} skipped.` : ""
  return { status: `${say}${skipped}`, remaining: null, ok: true }
}
