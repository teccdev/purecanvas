import { applyOps, buildSystemPrompt, type ApplyIssue } from "@/lib/ai/protocol"
import { aiTranscript, getAiSettings, pushAiTurn, type AiSettings } from "@/lib/ai/settings"
import { renderDesignViews, renderImageView } from "@/lib/ai/vision"
import { searchPixabay, type PixabayImageType } from "@/lib/pixabay"

export interface ChatOutcome {
  status: string
  remaining: number | null
  ok: boolean
}

interface ViewRequest {
  target: "canvas" | "image"
  id: string | null
}

interface SearchRequest {
  q: string
  type: PixabayImageType
  count: number
}

type ChatMessage = { role: "system" | "user" | "assistant"; content: unknown }

/** Rounds that may fetch a picture or search the stock library. */
const MAX_LOOK_ROUNDS = 3
const MAX_VIEWS = 3
const MAX_SEARCHES = 2

/**
 * Set once a provider rejects image parts. Keyed by model so switching to a
 * vision model in Settings re-enables attachment.
 */
let visionKey = ""
let visionRejected = false

function modelKey(settings: AiSettings): string {
  return settings.mode === "byok" ? `byok|${settings.baseUrl}|${settings.model}` : "free"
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

function opList(ops: unknown): Record<string, unknown>[] {
  if (!Array.isArray(ops)) return []
  return ops.filter(
    (op): op is Record<string, unknown> => !!op && typeof op === "object" && !Array.isArray(op)
  )
}

function viewRequests(ops: unknown): ViewRequest[] {
  const views: ViewRequest[] = []
  for (const raw of opList(ops)) {
    if (raw.op !== "view") continue
    views.push({
      target: raw.target === "image" ? "image" : "canvas",
      id: typeof raw.id === "string" ? raw.id : null,
    })
    if (views.length >= MAX_VIEWS) break
  }
  return views
}

function searchRequests(ops: unknown): SearchRequest[] {
  const requests: SearchRequest[] = []
  for (const raw of opList(ops)) {
    if (raw.op !== "search") continue
    const q = typeof raw.q === "string" ? raw.q.trim().slice(0, 120) : ""
    if (!q) continue
    const type: PixabayImageType =
      raw.type === "illustration" || raw.type === "vector" ? raw.type : "photo"
    const count =
      typeof raw.count === "number" && Number.isFinite(raw.count)
        ? Math.min(8, Math.max(1, Math.round(raw.count)))
        : 6
    requests.push({ q, type, count })
    if (requests.length >= MAX_SEARCHES) break
  }
  return requests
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

function disabledInput(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((entry) =>
    Array.isArray(entry.content)
      ? { ...entry, content: "Images cannot be attached for this model. Continue without viewing them." }
      : entry
  )
}

const CURRENT_ONLY = "The design as it is now, including edits from your last reply."

/** Pictures of the current design, one per slide when slides are on. */
async function designParts(): Promise<unknown[]> {
  try {
    const views = await renderDesignViews()
    const parts: unknown[] = []
    if (views.length > 1) parts.push({ type: "text", text: "Rendered slides:" })
    for (const view of views) {
      parts.push({ type: "text", text: `${view.label}:` })
      if (view.url) parts.push({ type: "image_url", image_url: { url: view.url } })
    }
    return parts
  } catch {
    return []
  }
}

async function buildViewParts(views: ViewRequest[]): Promise<unknown[]> {
  const parts: unknown[] = []
  for (const view of views) {
    try {
      if (view.target === "image") {
        if (!view.id) {
          parts.push({ type: "text", text: "A view of an image needs the image element id." })
          continue
        }
        const picture = await renderImageView(view.id)
        if ("error" in picture) {
          parts.push({ type: "text", text: picture.error })
          continue
        }
        parts.push({ type: "text", text: `${CURRENT_ONLY} Image element ${view.id}:` })
        parts.push({ type: "image_url", image_url: { url: picture.url } })
        continue
      }
      const design = await renderDesignViews()
      if (design.length === 0) {
        parts.push({ type: "text", text: "The design is empty." })
        continue
      }
      parts.push({ type: "text", text: CURRENT_ONLY })
      for (const viewPart of design) {
        parts.push({ type: "text", text: `${viewPart.label}:` })
        if (viewPart.url) parts.push({ type: "image_url", image_url: { url: viewPart.url } })
      }
    } catch {
      parts.push({ type: "text", text: "That view could not be rendered." })
    }
  }
  return parts
}

async function buildSearchParts(requests: SearchRequest[]): Promise<unknown[]> {
  const parts: unknown[] = []
  for (const request of requests) {
    try {
      const data = await searchPixabay(request.q, request.type, 1)
      const hits = data.hits.slice(0, request.count)
      if (hits.length === 0) {
        parts.push({
          type: "text",
          text: `No Pixabay ${request.type}s matched "${request.q}". Try a simpler query.`,
        })
        continue
      }
      const lines = hits.map(
        (hit, i) =>
          `${i + 1}. ${clip(hit.tags, 100)} — ${hit.webformatWidth}x${hit.webformatHeight} — ${hit.webformatURL}`
      )
      parts.push({
        type: "text",
        text: `Pixabay ${request.type} results for "${request.q}":\n${lines.join("\n")}\nUse one of these exact URLs in an image operation. Do not invent or change URLs.`,
      })
    } catch (err) {
      parts.push({
        type: "text",
        text: `Pixabay search failed: ${err instanceof Error ? err.message : "unknown error"}`,
      })
    }
  }
  return parts
}

async function requestChat(
  settings: AiSettings,
  messages: ChatMessage[]
): Promise<{ ok: true; content: string; truncated: boolean } | { ok: false; error: string }> {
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
    truncated?: boolean
  } | null
  if (!response.ok || !payload) {
    return { ok: false, error: payload?.error || "The assistant could not be reached." }
  }
  return { ok: true, content: payload.content || "", truncated: payload.truncated === true }
}

export async function sendAiEdit(
  message: string,
  onStatus?: (status: string) => void
): Promise<ChatOutcome> {
  const settings = getAiSettings()
  const key = modelKey(settings)
  if (key !== visionKey) {
    visionKey = key
    visionRejected = false
  }

  // Attach a picture of the design to every message so a vision model actually
  // sees the current state instead of guessing from coordinates.
  let userContent: unknown = message
  if (!visionRejected) {
    onStatus?.("Reading the design…")
    const pictures = await designParts()
    if (pictures.length > 0) {
      userContent = [{ type: "text", text: message }, ...pictures]
    }
  }

  let messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt() },
    ...aiTranscript(),
    { role: "user", content: userContent },
  ]
  let lookRounds = MAX_LOOK_ROUNDS
  let fallbackUsed = false
  let final: { say: string; ops: unknown } | null = null
  let appliedTotal = 0
  const issues: ApplyIssue[] = []

  for (;;) {
    const sent = await requestChat(settings, messages)
    if (!sent.ok) {
      // Some own-key models cannot take images. Retry once without them and
      // stop attaching for this model session.
      if (!fallbackUsed && hasImages(messages)) {
        fallbackUsed = true
        lookRounds = 0
        visionRejected = true
        messages = disabledInput(messages)
        continue
      }
      if (appliedTotal > 0) {
        return {
          status: `Applied ${appliedTotal} edit${appliedTotal === 1 ? "" : "s"}, then stopped: ${sent.error}`,
          remaining: null,
          ok: true,
        }
      }
      return { status: sent.error, remaining: null, ok: false }
    }
    const parsed = parseModelReply(sent.content)
    if (!parsed) {
      const reason = sent.truncated
        ? "That edit was too large for one reply. Ask for one or two slides at a time."
        : "Couldn't read that edit."
      return {
        status:
          appliedTotal > 0
            ? `Applied ${appliedTotal} edit${appliedTotal === 1 ? "" : "s"}, then stopped: ${reason}`
            : reason,
        remaining: null,
        ok: appliedTotal > 0,
      }
    }
    const searches = searchRequests(parsed.ops)
    const views = viewRequests(parsed.ops)
    if (searches.length === 0 && views.length === 0) {
      final = parsed
      break
    }
    if (lookRounds <= 0) {
      // Out of look rounds: treat it as final and apply its edits.
      final = parsed
      break
    }
    lookRounds -= 1
    // Apply this round's edits before showing the model the result. Otherwise
    // a reply that both edits and searches would lose its edits, and a view
    // would show a design that ignores them.
    const ran = await applyOps(parsed.ops)
    appliedTotal += ran.applied
    issues.push(...ran.errors)
    const parts: unknown[] = []
    if (ran.applied > 0) {
      parts.push({
        type: "text",
        text: `Applied ${ran.applied} edit${ran.applied === 1 ? "" : "s"} from your last reply. Do not repeat them.`,
      })
    }
    if (ran.errors.length > 0) {
      parts.push({
        type: "text",
        text: `Some operations were skipped: ${ran.errors
          .slice(0, 3)
          .map((issue) => issue.message)
          .join("; ")}`,
      })
    }
    if (searches.length > 0) {
      onStatus?.("Searching Pixabay…")
      parts.push(...(await buildSearchParts(searches)))
    }
    if (views.length > 0) {
      onStatus?.("Looking closer…")
      parts.push(...(await buildViewParts(views)))
    }
    messages = [
      ...messages,
      { role: "assistant", content: sent.content },
      { role: "user", content: parts },
    ]
  }

  if (final) {
    const result = await applyOps(final.ops)
    appliedTotal += result.applied
    issues.push(...result.errors)
  }
  const first = issues[0]?.message
  // Never report success for an edit that did not land.
  if (appliedTotal === 0 && issues.length > 0) {
    return {
      status: `Couldn't apply that: ${clip(first ?? "unknown error", 300)}`,
      remaining: null,
      ok: false,
    }
  }
  if (final) {
    pushAiTurn("user", message)
    pushAiTurn("assistant", JSON.stringify(final))
  }
  const say = clip(final?.say || (appliedTotal > 0 ? "Edited." : "No changes."), 2000)
  const skipped =
    issues.length > 0
      ? ` ${issues.length} skipped${first ? `: ${clip(first, 240)}` : "."}`
      : ""
  const prefix = issues.length > 0 ? `Partially applied · ${say}` : say
  return { status: `${prefix}${skipped}`, remaining: null, ok: true }
}
