import { applyOps, buildSystemPrompt, type ApplyIssue, type ApplyResult } from "@/lib/ai/protocol"
import { createOpStream } from "@/lib/ai/ops-stream"
import { aiTranscript, getAiSettings, pushAiTurn } from "@/lib/ai/settings"
import { requestChatStream, type ChatMessage } from "@/lib/ai/transport"
import { renderDesignViews, renderImageView } from "@/lib/ai/vision"
import { getBounds } from "@/lib/geometry"
import { slideFrame, slideTotal } from "@/lib/artboard"
import { searchPixabay, type PixabayImageType } from "@/lib/pixabay"
import { useAgent } from "@/store/useAgent"
import { useDoc } from "@/store/useDoc"
import type { Bounds } from "@/lib/types"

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

/** Rounds that may fetch a picture or search the stock library. */
const MAX_LOOK_ROUNDS = 3
const MAX_VIEWS = 3
const MAX_SEARCHES = 2
/** Minimum spacing between visual edits so the cursor can be followed. */
const MIN_OP_GAP_MS = 110
/** How long a removed element fades before it leaves the document. */
const EXIT_MS = 260

/**
 * Set once a provider rejects image parts. Keyed by model so switching to a
 * vision model in Settings re-enables attachment.
 */
let visionKey = ""
let visionRejected = false

function modelKey(settings: ReturnType<typeof getAiSettings>): string {
  return settings.mode === "byok" ? `byok|${settings.baseUrl}|${settings.model}` : "free"
}

function clip(value: string, max = 280): string {
  const clean = value.replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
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

/* ------------------------------------------------------------------ */
/* Live edit feedback                                                  */
/* ------------------------------------------------------------------ */

function unionOf(bounds: Bounds[]): Bounds | null {
  if (bounds.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const b of bounds) {
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.width)
    maxY = Math.max(maxY, b.y + b.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, rotation: 0 }
}

function currentBounds(ids: string[]): Map<string, Bounds> {
  const elements = useDoc.getState().elements
  const result = new Map<string, Bounds>()
  for (const id of ids) {
    const el = elements.find((item) => item.id === id)
    if (el) result.set(id, getBounds(el))
  }
  return result
}

function targetIds(op: Record<string, unknown>): string[] {
  const ids = new Set<string>()
  if (typeof op.id === "string") ids.add(op.id)
  if (Array.isArray(op.ids)) {
    for (const id of op.ids) if (typeof id === "string") ids.add(id)
  }
  return [...ids]
}

function changed(from: Bounds, to: Bounds): boolean {
  return (
    Math.abs(from.x - to.x) > 0.01 ||
    Math.abs(from.y - to.y) > 0.01 ||
    Math.abs(from.width - to.width) > 0.01 ||
    Math.abs(from.height - to.height) > 0.01
  )
}

/** Rough target for an operation before it is applied (helps slow images). */
function predictedFocus(op: Record<string, unknown>): Bounds | null {
  const doc = useDoc.getState()
  const a = doc.artboard
  if (op.op === "artboard") {
    return { x: a.x + a.width / 2, y: a.y + a.height / 2, width: 0, height: 0, rotation: 0 }
  }
  if (op.op === "update" && typeof op.id === "string") {
    const el = doc.elements.find((item) => item.id === op.id)
    if (!el) return null
    const bounds = getBounds(el)
    const patch = isRecord(op.patch) ? op.patch : op
    if (typeof patch.x === "number") bounds.x = patch.x
    if (typeof patch.y === "number") bounds.y = patch.y
    if (typeof patch.width === "number") bounds.width = patch.width
    if (typeof patch.height === "number") bounds.height = patch.height
    return bounds
  }
  if (op.op !== "add" && op.op !== "image" && op.op !== "svg") return null
  if (typeof op.x !== "number" || typeof op.y !== "number") return null
  let x = op.x
  let y = op.y
  const width = typeof op.width === "number" ? op.width : 0
  const height = typeof op.height === "number" ? op.height : 0
  if (typeof op.slide === "number" && a.slides) {
    const index = Math.floor(op.slide)
    if (index >= 0 && index < slideTotal(a)) {
      const frame = slideFrame(a, index)
      x += frame.x
      y += frame.y
    }
  }
  return { x: x + width / 2, y: y + height / 2, width: 0, height: 0, rotation: 0 }
}

/* ------------------------------------------------------------------ */
/* Chat                                                                */
/* ------------------------------------------------------------------ */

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
  onStatus?.("Editing…")

  let messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(settings.skill) },
    ...aiTranscript(),
    { role: "user", content: userContent },
  ]
  let lookRounds = MAX_LOOK_ROUNDS
  let fallbackUsed = false
  let final: { say: string; ops: unknown } | null = null
  let appliedTotal = 0
  let historyStarted = false
  let lastOpAt = 0
  const issues: ApplyIssue[] = []
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
  const gap = reduceMotion ? 0 : MIN_OP_GAP_MS
  const exitDelay = reduceMotion ? 0 : EXIT_MS

  const runOp = async (op: Record<string, unknown>): Promise<void> => {
    if (op.op === "view" || op.op === "search") return
    const wait = gap - (Date.now() - lastOpAt)
    if (wait > 0) await sleep(wait)
    const agent = useAgent.getState()
    const ids = targetIds(op)
    const before = currentBounds(ids)
    const removing = op.op === "remove"

    // Move the cursor to the target before the edit lands.
    const beforeBounds = unionOf([...before.values()])
    const predicted = beforeBounds ?? predictedFocus(op)
    if (predicted) agent.moveTo(predicted)

    if (removing && ids.length > 0) {
      for (const id of ids) agent.exit(id)
      if (exitDelay > 0) await sleep(exitDelay)
    }

    let result: ApplyResult
    try {
      result = await applyOps(op, { history: !historyStarted })
    } catch {
      issues.push({ index: -1, message: "That operation could not be applied." })
      lastOpAt = Date.now()
      return
    }
    if (result.applied > 0) historyStarted = true
    appliedTotal += result.applied
    issues.push(...result.errors)

    for (const id of result.createdIds) agent.enter(id)
    if (!removing) {
      const after = currentBounds([...ids, ...result.createdIds])
      for (const [id, from] of before) {
        const to = after.get(id)
        if (to && changed(from, to)) agent.motion(id, from, to)
      }
    }

    const focusIds = removing ? [] : [...ids, ...result.createdIds]
    const focus = unionOf([
      ...(removing ? before.values() : currentBounds(focusIds).values()),
    ])
    if (focus) agent.moveTo(focus)
    lastOpAt = Date.now()
  }

  const applyAll = async (ops: unknown): Promise<void> => {
    for (const op of opList(ops)) await runOp(op)
  }

  try {
    for (;;) {
      onStatus?.("Editing…")
      const parser = createOpStream()
      let streamed = 0
      let queue: Promise<void> = Promise.resolve()
      const enqueue = (op: Record<string, unknown>): void => {
        streamed += 1
        queue = queue.then(() => runOp(op))
      }
      const roundAppliedBefore = appliedTotal
      const roundIssueBefore = issues.length

      const reply = await requestChatStream(settings, messages, (delta) => {
        for (const op of parser.push(delta)) enqueue(op)
      })
      await queue

      if (streamed === 0 && reply.content) {
        const fallback = parseModelReply(reply.content)
        if (fallback) await applyAll(fallback.ops)
      }

      if (!reply.ok) {
        // Some own-key models cannot take images. Retry once without them, but
        // only while nothing has been applied (a retry would repeat work).
        if (!fallbackUsed && appliedTotal === 0 && hasImages(messages)) {
          fallbackUsed = true
          lookRounds = 0
          visionRejected = true
          messages = disabledInput(messages)
          continue
        }
        if (appliedTotal > 0) {
          return {
            status: `Applied ${appliedTotal} edit${appliedTotal === 1 ? "" : "s"}, then stopped: ${reply.error}`,
            remaining: null,
            ok: true,
          }
        }
        return { status: reply.error, remaining: null, ok: false }
      }

      const parsed = parseModelReply(reply.content)
      if (!parsed) {
        const reason = reply.truncated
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
        final = parsed
        break
      }
      lookRounds -= 1

      const parts: unknown[] = []
      const roundApplied = appliedTotal - roundAppliedBefore
      if (roundApplied > 0) {
        parts.push({
          type: "text",
          text: `Applied ${roundApplied} edit${roundApplied === 1 ? "" : "s"} from your last reply. Do not repeat them.`,
        })
      }
      const roundIssues = issues.slice(roundIssueBefore)
      if (roundIssues.length > 0) {
        parts.push({
          type: "text",
          text: `Some operations were skipped: ${roundIssues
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
        { role: "assistant", content: reply.content },
        { role: "user", content: parts },
      ]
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
  } finally {
    useAgent.getState().hide()
  }
}
