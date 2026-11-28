import { applyOps, buildSystemPrompt } from "@/lib/ai/protocol"
import { aiTranscript, getAiSettings, pushAiTurn, type AiSettings } from "@/lib/ai/settings"
import { renderDesignView, renderImageAsset } from "@/lib/ai/vision"

export interface ChatOutcome {
  status: string
  remaining: number | null
  ok: boolean
}

interface ViewRequest {
  target: "canvas" | "image"
  id: string | null
}

type ChatMessage = { role: "system" | "user" | "assistant"; content: unknown }

/** At most this many image rounds per message (each costs a provider request). */
const MAX_VIEW_ROUNDS = 2
const MAX_VIEWS = 3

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

function viewRequests(ops: unknown): ViewRequest[] {
  if (!Array.isArray(ops)) return []
  const views: ViewRequest[] = []
  for (const op of ops) {
    if (!op || typeof op !== "object") continue
    const raw = op as Record<string, unknown>
    if (raw.op !== "view") continue
    views.push({
      target: raw.target === "image" ? "image" : "canvas",
      id: typeof raw.id === "string" ? raw.id : null,
    })
    if (views.length >= MAX_VIEWS) break
  }
  return views
}

function hasImages(messages: ChatMessage[]): boolean {
  return messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some(
        (part) => !!part && typeof part === "object" && (part as { type?: unknown }).type === "image_url"
      )
  )
}

async function buildViewParts(views: ViewRequest[]): Promise<unknown[]> {
  const parts: unknown[] = []
  for (const view of views) {
    try {
      const url =
        view.target === "image" && view.id ? await renderImageAsset(view.id) : await renderDesignView()
      if (url) {
        parts.push({
          type: "text",
          text: view.target === "image" ? `Image element ${view.id ?? ""}:` : "Rendered design:",
        })
        parts.push({ type: "image_url", image_url: { url } })
      } else {
        parts.push({
          type: "text",
          text:
            view.target === "image"
              ? `No image asset was found for ${view.id ?? "that element"}.`
              : "The design is empty.",
        })
      }
    } catch {
      parts.push({ type: "text", text: "That view could not be rendered." })
    }
  }
  return parts
}

async function requestChat(
  settings: AiSettings,
  messages: ChatMessage[]
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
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
    return { ok: false, error: payload?.error || "The assistant could not be reached." }
  }
  return { ok: true, content: payload.content || "" }
}

export async function sendAiEdit(
  message: string,
  onStatus?: (status: string) => void
): Promise<ChatOutcome> {
  const settings = getAiSettings()
  let messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt() },
    ...aiTranscript(),
    { role: "user", content: message },
  ]
  let viewsLeft = MAX_VIEW_ROUNDS
  let fallbackUsed = false
  let final: { say: string; ops: unknown } | null = null

  for (;;) {
    const sent = await requestChat(settings, messages)
    if (!sent.ok) {
      // Some own-key models cannot take images. Retry once without them.
      if (!fallbackUsed && hasImages(messages)) {
        fallbackUsed = true
        viewsLeft = 0
        messages = messages.map((entry) =>
          Array.isArray(entry.content)
            ? { ...entry, content: "Images cannot be attached for this model. Continue without viewing them." }
            : entry
        )
        continue
      }
      return { status: sent.error, remaining: null, ok: false }
    }
    const parsed = parseModelReply(sent.content)
    if (!parsed) return { status: "Couldn't read that edit.", remaining: null, ok: false }
    const views = viewRequests(parsed.ops)
    if (views.length === 0 || viewsLeft <= 0) {
      final = parsed
      break
    }
    viewsLeft -= 1
    onStatus?.("Looking at the design…")
    const parts = await buildViewParts(views)
    messages = [
      ...messages,
      { role: "assistant", content: sent.content },
      { role: "user", content: parts },
    ]
  }

  const result = await applyOps(final.ops)
  pushAiTurn("user", message)
  pushAiTurn("assistant", JSON.stringify(final))
  const say = clip(final.say || (result.applied > 0 ? "Edited." : "No changes."))
  const skipped = result.errors.length > 0 ? ` ${result.errors.length} skipped.` : ""
  return { status: `${say}${skipped}`, remaining: null, ok: true }
}
