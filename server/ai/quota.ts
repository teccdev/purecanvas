import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { getAnalyticsEnv, getRedisConfig, isVercel } from '../analytics/env.js'
import { redisCommand } from '../analytics/redis.js'

/** Shown for every free-tier limit and for the abuse check. */
export const RATE_LIMIT_MESSAGE = 'Rate limit hit. Please wait a few minutes.'

const PER_MINUTE = 10
const PER_HOUR = 100
const PER_DAY = 200

const BURST_WINDOW_MS = 10_000
const BURST_COUNT = 7
const REPEAT_WINDOW_MS = 2 * 60_000
const REPEAT_COUNT = 6
const COOLDOWN_MS = 10 * 60_000
const TRAIL_KEEP_MS = 10 * 60_000

interface TrailHit {
  h: string
  at: number
}

interface Trail {
  at: number[]
  hits: TrailHit[]
  until: number
}

const counts = new Map<string, { n: number; exp: number }>()
const trails = new Map<string, Trail>()

function header(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

export function clientIp(req: IncomingMessage): string {
  const real = header(req.headers['x-real-ip']).trim()
  if (real) return real
  const vercel = header(req.headers['x-vercel-forwarded-for']).split(',')[0]?.trim()
  if (vercel) return vercel
  const forwarded = header(req.headers['x-forwarded-for'])
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  if (forwarded.length > 0) return forwarded[forwarded.length - 1] ?? 'unknown'
  return req.socket.remoteAddress ?? 'unknown'
}

function ipHash(ip: string, secret: string): string {
  return createHash('sha256').update(secret + ip).digest('hex')
}

function messageHash(secret: string, text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  return createHash('sha256').update(`${secret}\n${trimmed}`).digest('hex').slice(0, 16)
}

function nextUtcMidnight(now = new Date()): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
}

function stamp(now: Date, size: 'minute' | 'hour' | 'day'): string {
  const iso = now.toISOString()
  if (size === 'day') return iso.slice(0, 10)
  if (size === 'hour') return iso.slice(0, 13)
  return iso.slice(0, 16)
}

function emptyTrail(): Trail {
  return { at: [], hits: [], until: 0 }
}

function parseTrail(raw: unknown): Trail {
  if (typeof raw !== 'string' || !raw) return emptyTrail()
  try {
    const parsed = JSON.parse(raw) as Partial<Trail>
    const at = Array.isArray(parsed.at) ? parsed.at.filter((n) => typeof n === 'number') : []
    const hits = Array.isArray(parsed.hits)
      ? parsed.hits.filter(
          (hit): hit is TrailHit =>
            !!hit && typeof hit.h === 'string' && typeof hit.at === 'number',
        )
      : []
    const until = typeof parsed.until === 'number' ? parsed.until : 0
    return { at: at.slice(-24), hits: hits.slice(-16), until }
  } catch {
    return emptyTrail()
  }
}

/**
 * Burst, repeated-prompt, and fixed-interval checks. The trail stores timestamps
 * and a short hash of the latest user message, never the message itself.
 */
export function assessAbuse(previous: Trail, now: number, hash: string): { block: boolean; trail: Trail } {
  const at = [...previous.at.filter((t) => now - t < TRAIL_KEEP_MS), now].slice(-24)
  const hits = [
    ...previous.hits.filter((hit) => now - hit.at < TRAIL_KEEP_MS),
    ...(hash ? [{ h: hash, at: now }] : []),
  ].slice(-16)
  let block = previous.until > now
  let until = previous.until
  if (!block) {
    const burst = at.filter((t) => now - t < BURST_WINDOW_MS).length >= BURST_COUNT
    const repeated =
      hash !== '' && hits.filter((hit) => hit.h === hash && now - hit.at < REPEAT_WINDOW_MS).length >= REPEAT_COUNT
    let mechanical = false
    if (at.length >= 6) {
      const tail = at.slice(-6)
      const gaps: number[] = []
      for (let i = 1; i < tail.length; i++) gaps.push(tail[i] - tail[i - 1])
      const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length
      mechanical = gaps.every((gap) => gap > 0 && gap < 2_000 && Math.abs(gap - mean) <= 40)
    }
    if (burst || repeated || mechanical) {
      block = true
      until = now + COOLDOWN_MS
    }
  }
  return { block, trail: { at, hits, until } }
}

export interface QuotaTake {
  ok: true
  release: () => Promise<void>
}

export interface QuotaDeny {
  ok: false
  status: number
  error: string
}

/**
 * Explicit predicate so the deny branch type-checks even when the compiler
 * runs without strict mode (Vercel's per-function check disables it).
 */
export function isQuotaDeny(slot: QuotaTake | QuotaDeny): slot is QuotaDeny {
  return slot.ok === false
}

function deny(): QuotaDeny {
  return { ok: false, status: 429, error: RATE_LIMIT_MESSAGE }
}

function windows(id: string, now: Date): Array<{ key: string; ttl: number; limit: number }> {
  const env = getAnalyticsEnv()
  const dayTtl = Math.max(60, Math.ceil((nextUtcMidnight(now) - now.getTime()) / 1000))
  return [
    { key: `pc:ai:v2:${env}:m:${stamp(now, 'minute')}:${id}`, ttl: 120, limit: PER_MINUTE },
    { key: `pc:ai:v2:${env}:h:${stamp(now, 'hour')}:${id}`, ttl: 7_200, limit: PER_HOUR },
    { key: `pc:ai:v2:${env}:d:${stamp(now, 'day')}:${id}`, ttl: dayTtl, limit: PER_DAY },
  ]
}

export async function takeFreeSlot(
  ip: string,
  userText: string,
  now = new Date(),
): Promise<QuotaTake | QuotaDeny> {
  const secret = process.env.AI_QUOTA_SECRET?.trim() ?? ''
  const redis = getRedisConfig()
  if (!secret || !redis) {
    if (isVercel()) {
      return { ok: false, status: 503, error: 'Free AI is not configured.' }
    }
    return takeMemorySlot(ip, secret || 'dev', userText, now)
  }
  const id = ipHash(ip, secret)
  const hash = messageHash(secret, userText)
  const trailKey = `pc:ai:v2:${getAnalyticsEnv()}:trail:${id}`
  const judged = assessAbuse(parseTrail(await redisCommand<string | null>(redis, ['GET', trailKey])), now.getTime(), hash)
  const trailTtl = Math.max(15 * 60, Math.ceil((judged.trail.until - now.getTime()) / 1000) + 30)
  await redisCommand(redis, ['SET', trailKey, JSON.stringify(judged.trail), 'EX', trailTtl])
  if (judged.block) return deny()

  const taken: string[] = []
  for (const window of windows(id, now)) {
    const count = await redisCommand<number>(redis, ['INCR', window.key])
    await redisCommand(redis, ['EXPIRE', window.key, window.ttl])
    if (count > window.limit) {
      await releaseRedis(redis, [window.key, ...taken])
      return deny()
    }
    taken.push(window.key)
  }
  return {
    ok: true,
    release: () => releaseRedis(redis, taken),
  }
}

async function releaseRedis(redis: { url: string; token: string }, keys: string[]): Promise<void> {
  for (const key of keys) await redisCommand(redis, ['DECR', key])
}

function takeMemorySlot(ip: string, secret: string, userText: string, now: Date): QuotaTake | QuotaDeny {
  const id = ipHash(ip, secret)
  const trailKey = `trail:${id}`
  const judged = assessAbuse(trails.get(trailKey) ?? emptyTrail(), now.getTime(), messageHash(secret, userText))
  trails.set(trailKey, judged.trail)
  if (trails.size > 500) {
    for (const [key, trail] of trails) {
      const latest = trail.at[trail.at.length - 1] ?? 0
      if (now.getTime() - latest > TRAIL_KEEP_MS && trail.until < now.getTime()) trails.delete(key)
    }
  }
  if (judged.block) return deny()

  const taken: string[] = []
  for (const window of windows(id, now)) {
    const count = memIncr(window.key, window.ttl, now.getTime())
    if (count > window.limit) {
      memDecr(window.key)
      for (const key of taken) memDecr(key)
      return deny()
    }
    taken.push(window.key)
  }
  return {
    ok: true,
    release: async () => {
      for (const key of taken) memDecr(key)
    },
  }
}

function memIncr(key: string, ttlSec: number, now: number): number {
  const current = counts.get(key)
  const fresh = !current || current.exp <= now
  const n = (fresh ? 0 : current.n) + 1
  counts.set(key, { n, exp: fresh ? now + ttlSec * 1000 : current.exp })
  if (counts.size > 1000) {
    for (const [stored, value] of counts) {
      if (value.exp <= now) counts.delete(stored)
    }
  }
  return n
}

function memDecr(key: string): void {
  const current = counts.get(key)
  if (!current) return
  current.n = Math.max(0, current.n - 1)
}
