import type { AiSettings } from "@/lib/ai/settings"

export type ChatMessage = { role: "system" | "user" | "assistant"; content: unknown }

export interface ChatReply {
  ok: boolean
  content: string
  truncated: boolean
  error: string
}

const STREAM_TIMEOUT_MS = 150_000

interface StreamEvent {
  type?: unknown
  text?: unknown
  error?: unknown
  truncated?: unknown
}

function bodyFor(settings: AiSettings, messages: ChatMessage[]): Record<string, unknown> {
  const body: Record<string, unknown> = { mode: settings.mode, messages, stream: true }
  if (settings.mode === "byok") {
    body.baseUrl = settings.baseUrl
    body.apiKey = settings.apiKey
    body.model = settings.model
  }
  return body
}

/** Apply the content of a non-streaming fallback reply in one piece. */
function readBuffered(payload: unknown, onDelta: (text: string) => void): ChatReply {
  const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null
  const content = typeof record?.content === "string" ? record.content : ""
  onDelta(content)
  return {
    ok: true,
    content,
    truncated: record?.truncated === true,
    error: "",
  }
}

export async function requestChatStream(
  settings: AiSettings,
  messages: ChatMessage[],
  onDelta: (text: string) => void,
): Promise<ChatReply> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch("/api/ai/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyFor(settings, messages)),
      signal: controller.signal,
    })
  } catch {
    window.clearTimeout(timer)
    return { ok: false, content: "", truncated: false, error: "The assistant could not be reached." }
  }

  const type = response.headers.get("content-type") ?? ""
  if (!response.ok) {
    window.clearTimeout(timer)
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null
    const message = typeof payload?.error === "string" ? payload.error : "The assistant could not be reached."
    return { ok: false, content: "", truncated: false, error: message }
  }

  if (!type.includes("text/event-stream") || !response.body) {
    window.clearTimeout(timer)
    const payload = (await response.json().catch(() => null)) as unknown
    return readBuffered(payload, onDelta)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let content = ""
  let truncated = false
  let failure = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n")
      let split = buffer.indexOf("\n\n")
      while (split >= 0) {
        const frame = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue
          const data = line.slice(5).trim()
          if (!data) continue
          let event: StreamEvent
          try {
            event = JSON.parse(data) as StreamEvent
          } catch {
            continue
          }
          if (event.type === "delta" && typeof event.text === "string") {
            content += event.text
            onDelta(event.text)
          } else if (event.type === "done") {
            truncated = event.truncated === true
          } else if (event.type === "error") {
            failure = typeof event.error === "string" ? event.error : "The assistant stopped."
          }
        }
        split = buffer.indexOf("\n\n")
      }
    }
  } catch {
    if (!failure) failure = "The connection to the assistant was lost."
  } finally {
    window.clearTimeout(timer)
    reader.releaseLock()
  }

  if (failure) {
    return { ok: false, content, truncated, error: failure }
  }
  return { ok: true, content, truncated, error: "" }
}
