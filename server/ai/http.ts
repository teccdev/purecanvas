import { lookup } from 'node:dns/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { clientIp, isQuotaDeny, takeFreeSlot } from './quota.js'

export const FREE_MODEL = 'deepseek/deepseek-v4.1-flash-1017'
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
const MAX_BODY_BYTES = 6_000_000
const MAX_MESSAGES = 20
const PROVIDER_TIMEOUT_MS = 45_000
/** DeepSeek allows a very large completion; own-key providers vary. */
const FREE_MAX_TOKENS = 32_000
const BYOK_MAX_TOKENS = 16_000
const FALLBACK_MAX_TOKENS = 8_000

interface StreamEvent {
  type: 'delta' | 'done' | 'error'
  text?: string
  truncated?: boolean
  error?: string
}

function openEventStream(res: ServerResponse): void {
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.flushHeaders()
}

function writeEvent(res: ServerResponse, event: StreamEvent): void {
  if (res.destroyed || res.writableEnded) return
  res.write(`data: ${JSON.stringify(event)}\n\n`)
}

function streamLine(line: string, emit: (text: string) => void): { delta: string; truncated: boolean } {
  let text = ''
  let truncated = false
  if (!line.startsWith('data:')) return { delta: text, truncated }
  const data = line.slice(5).trim()
  if (!data || data === '[DONE]') return { delta: text, truncated }
  let parsed: unknown
  try {
    parsed = JSON.parse(data) as unknown
  } catch {
    return { delta: text, truncated }
  }
  const record = parsed as {
    choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }>
    error?: { message?: unknown }
  }
  if (record.error) {
    throw new Error(typeof record.error.message === 'string' ? record.error.message : 'provider error')
  }
  const choice = record.choices?.[0]
  if (choice?.finish_reason === 'length') truncated = true
  const delta = choice?.delta?.content
  if (typeof delta === 'string' && delta) {
    text += delta
    emit(delta)
  }
  return { delta: text, truncated }
}

async function pumpProviderStream(
  upstream: Response,
  emit: (text: string) => void,
): Promise<{ text: string; truncated: boolean }> {
  if (!upstream.body) return { text: '', truncated: false }
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).replace(/\r$/, '')
        buffer = buffer.slice(at + 1)
        const result = streamLine(line, emit)
        text += result.delta
        truncated = truncated || result.truncated
      }
    }
    const tail = buffer.trim()
    if (tail) {
      const result = streamLine(tail, emit)
      text += result.delta
      truncated = truncated || result.truncated
    }
  } finally {
    reader.releaseLock()
  }
  return { text, truncated }
}

interface ChatTextPart {
  type: 'text'
  text: string
}

interface ChatImagePart {
  type: 'image_url'
  image_url: { url: string }
}

type ChatContent = string | Array<ChatTextPart | ChatImagePart>

interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: ChatContent
}

function header(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(JSON.stringify(body))
}

function sameOrigin(req: IncomingMessage): boolean {
  const origin = header(req.headers.origin)
  if (!origin || origin === 'null') return true
  try {
    const originHost = new URL(origin).host
    const forwardedHost = header(req.headers['x-forwarded-host']).split(',')[0]?.trim()
    const host = forwardedHost || header(req.headers.host)
    return originHost === host
  } catch {
    return false
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const prepared = (req as IncomingMessage & { body?: unknown }).body
  if (typeof prepared === 'string') return prepared
  if (Buffer.isBuffer(prepared)) return prepared.toString('utf8')
  if (prepared && typeof prepared === 'object') return JSON.stringify(prepared)
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/
const MAX_IMAGE_PART_CHARS = 3_000_000
const MAX_PARTS = 24

function parseContent(value: unknown, role: ChatMessage['role']): ChatContent | null {
  if (typeof value === 'string') {
    // A large streamed reply is echoed back on a search/view round, so the
    // assistant needs room beyond the 8k a short user message needs.
    const max = role === 'user' ? 16_000 : 120_000
    return value.length > max ? null : value
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PARTS) return null
  if (role === 'system') return null
  const parts: Array<ChatTextPart | ChatImagePart> = []
  for (const part of value) {
    if (!part || typeof part !== 'object') return null
    const raw = part as Record<string, unknown>
    if (raw.type === 'text') {
      if (typeof raw.text !== 'string' || raw.text.length > 8_000) return null
      parts.push({ type: 'text', text: raw.text })
    } else if (raw.type === 'image_url') {
      const image = raw.image_url
      if (!image || typeof image !== 'object') return null
      const url = (image as { url?: unknown }).url
      if (typeof url !== 'string' || url.length > MAX_IMAGE_PART_CHARS) return null
      if (!DATA_IMAGE_RE.test(url)) return null
      parts.push({ type: 'image_url', image_url: { url } })
    } else {
      return null
    }
  }
  return parts
}

function parseMessages(value: unknown): ChatMessage[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MESSAGES) return null
  const messages: ChatMessage[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return null
    const role = (item as { role?: unknown }).role
    const content = (item as { content?: unknown }).content
    if (role !== 'system' && role !== 'user' && role !== 'assistant') return null
    const parsed = parseContent(content, role)
    if (!parsed) return null
    messages.push({ role, content: parsed })
  }
  return messages
}

/** The text of a message, for the abuse hash only. */
function messageText(content: ChatContent): string {
  if (typeof content === 'string') return content
  return content
    .filter((part): part is ChatTextPart => part.type === 'text')
    .map((part) => part.text)
    .join(' ')
}

function isPrivateIp(ip: string): boolean {
  const value = ip.toLowerCase().replace(/^::ffff:/, '')
  if (value.includes(':')) {
    return (
      value === '::1' ||
      value === '::' ||
      value.startsWith('fe80:') ||
      value.startsWith('fc') ||
      value.startsWith('fd')
    )
  }
  const parts = value.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

async function assertPublicHttps(target: string): Promise<URL> {
  const url = new URL(target)
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('private')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('private')
  }
  if (isPrivateIp(host)) throw new Error('private')
  const addresses = await lookup(host, { all: true, verbatim: true })
  if (addresses.length === 0 || addresses.some((entry: { address: string }) => isPrivateIp(entry.address))) {
    throw new Error('private')
  }
  return url
}

async function postProvider(
  url: string,
  key: string,
  body: string,
  referer: boolean,
  timeoutMs = PROVIDER_TIMEOUT_MS,
): Promise<Response> {
  let current = url
  for (let hop = 0; hop < 3; hop++) {
    await assertPublicHttps(current)
    const response = await fetch(current, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...(referer
          ? { 'HTTP-Referer': 'https://www.purecanvas.app', 'X-Title': 'PureCanvas' }
          : {}),
      },
      body,
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error('redirect')
      current = new URL(location, current).toString()
      continue
    }
    return response
  }
  throw new Error('redirect')
}

function providerError(status: number): string {
  if (status === 401 || status === 403) return 'The provider rejected the API key.'
  if (status === 429) return 'The provider rate limit was reached.'
  return 'The model provider returned an error.'
}

function assistantText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const choice = (payload as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]
  const content = choice?.message?.content
  if (typeof content === 'string' && content.trim()) return content
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .join('')
    return text.trim() ? text : null
  }
  return null
}

function finishReason(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const choice = (payload as { choices?: Array<{ finish_reason?: unknown }> }).choices?.[0]
  return typeof choice?.finish_reason === 'string' ? choice.finish_reason : null
}

export async function handleAiChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' })
    return
  }
  if (!sameOrigin(req)) {
    sendJson(res, 403, { error: 'Cross-origin chat is not allowed.' })
    return
  }
  let raw = ''
  try {
    raw = await readBody(req)
  } catch {
    sendJson(res, 413, { error: 'That request is too large.' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    sendJson(res, 400, { error: 'Expected JSON.' })
    return
  }
  if (!parsed || typeof parsed !== 'object') {
    sendJson(res, 400, { error: 'Expected JSON.' })
    return
  }
  const body = parsed as Record<string, unknown>
  const messages = parseMessages(body.messages)
  if (!messages) {
    sendJson(res, 400, { error: 'Those messages could not be sent.' })
    return
  }
  const mode = body.mode === 'byok' ? 'byok' : body.mode === 'free' ? 'free' : null
  if (!mode) {
    sendJson(res, 400, { error: 'Choose PureCanvas free or your own key.' })
    return
  }

  let endpoint = OPENROUTER_URL
  let key = process.env.OPENROUTER_API_KEY?.trim() ?? ''
  let model: string = FREE_MODEL
  let referer = true
  let release: (() => Promise<void>) | null = null

  if (mode === 'free') {
    if (!key) {
      sendJson(res, 503, { error: 'Free AI is not configured.' })
      return
    }
    const lastUser = [...messages].reverse().find((message) => message.role === 'user')
    const userText = lastUser ? messageText(lastUser.content) : ''
    let slot: Awaited<ReturnType<typeof takeFreeSlot>>
    try {
      slot = await takeFreeSlot(clientIp(req), userText)
    } catch {
      sendJson(res, 503, { error: 'Free AI is not configured.' })
      return
    }
    if (isQuotaDeny(slot)) {
      sendJson(res, slot.status, { error: slot.error })
      return
    }
    release = slot.release
  } else {
    if (typeof body.baseUrl !== 'string' || typeof body.apiKey !== 'string' || typeof body.model !== 'string') {
      sendJson(res, 400, { error: 'Add a base URL, API key, and model in Settings.' })
      return
    }
    const modelName = body.model.trim()
    if (!modelName || modelName.length > 120 || /[\r\n]/.test(modelName)) {
      sendJson(res, 400, { error: 'That model name cannot be used.' })
      return
    }
    try {
      const url = await assertPublicHttps(body.baseUrl.trim())
      endpoint = `${url.toString().replace(/\/+$/, '')}/chat/completions`
      await assertPublicHttps(endpoint)
    } catch {
      sendJson(res, 400, { error: 'That provider URL is not allowed.' })
      return
    }
    key = body.apiKey.trim()
    if (!key || key.length > 400) {
      sendJson(res, 400, { error: 'Add an API key in Settings.' })
      return
    }
    model = modelName
    referer = false
  }

  const wantsStream = body.stream === true
  // The model's 1M-token context is input, not output. A full deck needs room
  // for every operation, so give the free model a large output budget. Own-key
  // providers often allow less, so start lower and fall back on a 400.
  const preferredMax = mode === 'free' ? FREE_MAX_TOKENS : BYOK_MAX_TOKENS
  const bodyFor = (tokens: number, jsonMode = true, stream = false): string =>
    JSON.stringify({
      model,
      messages,
      temperature: 0.2,
      max_tokens: tokens,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      ...(stream ? { stream: true } : {}),
    })

  try {
    const started = Date.now()
    let maxTokens = preferredMax
    let upstream = await postProvider(endpoint, key, bodyFor(maxTokens, true, wantsStream), referer)
    if (upstream.status === 400 && maxTokens > FALLBACK_MAX_TOKENS) {
      // Some providers reject a max_tokens above their own limit.
      maxTokens = FALLBACK_MAX_TOKENS
      upstream = await postProvider(endpoint, key, bodyFor(maxTokens, true, wantsStream), referer)
    }
    if (wantsStream && !upstream.ok) {
      // Some providers reject streaming. Retry buffered; the reply is then
      // sent to the client as a single delta.
      upstream = await postProvider(endpoint, key, bodyFor(maxTokens, true, false), referer)
    }
    if (!upstream.ok) {
      console.error('[ai] provider status', upstream.status)
      if (release) await release()
      sendJson(res, 502, { error: providerError(upstream.status) })
      return
    }

    const retryWithPlainJson = async (): Promise<string | null> => {
      if (Date.now() - started >= 20_000) return null
      const retry = await postProvider(
        endpoint,
        key,
        bodyFor(maxTokens, false, false),
        referer,
        30_000,
      )
      return retry.ok ? assistantText(await retry.json()) : null
    }

    if (!wantsStream) {
      const payload = (await upstream.json()) as unknown
      const completion = assistantText(payload) ?? (await retryWithPlainJson())
      if (!completion) {
        if (release) await release()
        sendJson(res, 502, {
          error:
            finishReason(payload) === 'length'
              ? 'That edit was too large for one reply. Ask for one or two slides at a time.'
              : 'The model returned an empty response. Try a shorter request.',
        })
        return
      }
      sendJson(res, 200, {
        content: completion,
        ...(finishReason(payload) === 'length' ? { truncated: true } : {}),
      })
      return
    }

    const isSse = (upstream.headers.get('content-type') ?? '').includes('text/event-stream')
    let text = ''
    let truncated = false
    let opened = false
    const emit = (delta: string): void => {
      if (!delta) return
      if (!opened) {
        openEventStream(res)
        opened = true
      }
      writeEvent(res, { type: 'delta', text: delta })
    }

    try {
      if (isSse) {
        const result = await pumpProviderStream(upstream, emit)
        text = result.text
        truncated = result.truncated
      } else {
        const payload = (await upstream.json()) as unknown
        const completion = assistantText(payload)
        if (completion) {
          text = completion
          truncated = finishReason(payload) === 'length'
          emit(completion)
        }
      }
    } catch (streamErr) {
      console.error('[ai] stream failed', streamErr instanceof Error ? streamErr.message : 'unknown')
      if (opened) {
        if (release) await release()
        writeEvent(res, { type: 'error', error: 'The model provider stopped while replying.' })
        res.end()
        return
      }
      throw streamErr
    }

    if (!text) {
      const completion = await retryWithPlainJson()
      if (!completion) {
        if (release) await release()
        sendJson(res, 502, {
          error: truncated
            ? 'That edit was too large for one reply. Ask for one or two slides at a time.'
            : 'The model returned an empty response. Try a shorter request.',
        })
        return
      }
      text = completion
      emit(completion)
    }

    writeEvent(res, { type: 'done', truncated })
    res.end()
  } catch (err) {
    const blocked = err instanceof Error && err.message === 'private'
    console.error('[ai] provider request failed', blocked ? 'blocked-url' : 'unreachable')
    if (release) await release()
    if (res.headersSent) {
      writeEvent(res, {
        type: 'error',
        error: blocked ? 'That provider URL is not allowed.' : 'The model provider could not be reached.',
      })
      res.end()
      return
    }
    sendJson(res, blocked ? 400 : 502, {
      error: blocked ? 'That provider URL is not allowed.' : 'The model provider could not be reached.',
    })
  }
}
