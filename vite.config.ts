import fs from 'node:fs'
import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { analyticsDevPlugin } from './server/analytics/dev-plugin.js'
import { aiDevPlugin } from './server/ai/dev-plugin.js'

/** Values from .env files, later files winning. Does not consult process.env. */
function readProjectEnv(mode: string): Record<string, string> {
  const names = ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]
  const parsed: Record<string, string> = {}
  for (const name of names) {
    let text = ''
    try {
      text = fs.readFileSync(path.resolve(process.cwd(), name), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const body = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
      const eq = body.indexOf('=')
      if (eq <= 0) continue
      const key = body.slice(0, eq).trim()
      let value = body.slice(eq + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      parsed[key] = value
    }
  }
  return parsed
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Load .env so the Pixabay proxy can inject the API key. Vite does not
  // populate process.env from .env inside the config file by default, so we
  // read it directly as a fallback in case loadEnv misses it.
  const env = loadEnv(mode, process.cwd(), '')
  // Vite keeps a variable that is already set in the shell. A machine-wide
  // OPENROUTER_API_KEY would otherwise hide the project .env value. These
  // keys are read straight from the env files so the project file wins.
  const projectEnvKeys = ['OPENROUTER_API_KEY', 'AI_QUOTA_SECRET']
  const fileEnv = readProjectEnv(mode)
  for (const key of projectEnvKeys) {
    const value = fileEnv[key]?.trim()
    if (value) process.env[key] = value
  }
  const openRouterFile = fileEnv.OPENROUTER_API_KEY?.trim()
  console.log(
    'OpenRouter key:',
    openRouterFile && process.env.OPENROUTER_API_KEY === openRouterFile
      ? 'project .env'
      : process.env.OPENROUTER_API_KEY
        ? 'shell'
        : 'MISSING',
  )

  // The analytics handlers run inside the Vite dev/preview server process and
  // read these from process.env, exactly like the deployed Vercel functions.
  // Never expose them to the client bundle.
  const analyticsServerKeys = [
    'ANALYTICS_PASSWORD',
    'ANALYTICS_SESSION_SECRET',
    'ANALYTICS_ENV',
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
    'KV_REST_API_URL',
    'KV_REST_API_TOKEN',
  ]
  for (const key of analyticsServerKeys) {
    if (!process.env[key] && env[key]) process.env[key] = env[key]
  }

  let pixabayKey = env.PIXABAY_KEY
  if (!pixabayKey) {
    try {
      const envFile = fs.readFileSync(path.resolve(process.cwd(), '.env'), 'utf8')
      const match = envFile.match(/^PIXABAY_KEY=(.+)$/m)
      if (match) pixabayKey = match[1].trim()
    } catch {
      /* ignore */
    }
  }
  console.log("Pixabay key:", pixabayKey ? "loaded" : "MISSING")

  // Upstream request budget. Per-attempt timeout × retries + backoff stays
  // under ~10s so a hanging Pixabay fails fast instead of stalling the browser
  // fetch until it rejects with the opaque "TypeError: Failed to fetch".
  const UPSTREAM_TIMEOUT_MS = 4500
  const UPSTREAM_RETRIES = 2
  const RETRY_BACKOFF_MS = 400

  // fetch() with an AbortController timeout plus a small retry. A fetch
  // rejection is retried; a timeout aborts the attempt so the retry gets a
  // fresh connection rather than waiting on the same stuck socket.
  async function fetchUpstream(target: string): Promise<Response> {
    let lastErr: unknown
    for (let attempt = 1; attempt <= UPSTREAM_RETRIES; attempt++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
      try {
        return await fetch(target, { signal: controller.signal })
      } catch (err) {
        lastErr = err
        if (attempt < UPSTREAM_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS * attempt))
        }
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Upstream fetch failed')
  }

  // Custom middleware that proxies /api/pixabay → pixabay.com/api, injecting
  // the API key. More reliable than the built-in proxy for query rewrites.
  function pixabayProxy(): Plugin {
    return {
      name: 'pixabay-proxy',
      configureServer(server) {
        server.middlewares.use('/api/pixabay', async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const params = new URLSearchParams(url.search)
          if (!params.has('key')) {
            if (!pixabayKey) {
              res.statusCode = 500
              res.setHeader('Content-Type', 'application/json')
              res.end(JSON.stringify({ error: 'PIXABAY_KEY is not configured' }))
              return
            }
            params.set('key', pixabayKey)
          }
          // Map the internal "type" param to Pixabay's "image_type" — mirrors
          // the production API route (api/pixabay.ts) so results are identical.
          const type = params.get('type')
          if (type !== null) {
            params.delete('type')
            params.set('image_type', type)
          }
          const target = `https://pixabay.com/api/?${params.toString()}`
          // Never log the API key: redact it in dev logs.
          const logged = new URLSearchParams(params)
          if (logged.has('key')) logged.set('key', '***')
          console.log('[pixabay proxy] →', `https://pixabay.com/api/?${logged.toString()}`)
          try {
            const upstream = await fetchUpstream(target)
            const body = await upstream.text()
            res.statusCode = upstream.status
            res.setHeader('Content-Type', 'application/json')
            res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400')
            res.end(body)
          } catch (err) {
            const timedOut = err instanceof Error && err.name === 'AbortError'
            console.error('[pixabay proxy] upstream failed:', err)
            res.statusCode = timedOut ? 504 : 502
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ error: 'Pixabay is temporarily unreachable, try again.' }))
          }
        })
      },
    }
  }

  return {
    plugins: [react(), tailwindcss(), pixabayProxy(), analyticsDevPlugin(), aiDevPlugin()],
    server: {
      // Allow Cloudflare quick tunnels (trycloudflare) to reach the dev server.
      allowedHosts: ['localhost', '.trycloudflare.com', '.cloudflareaccess.com'],
      // Local analytics writes here; don't let the watcher react to it.
      watch: { ignored: ['**/.data/**'] },
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src'),
      },
    },
  }
})
