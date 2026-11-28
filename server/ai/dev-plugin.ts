import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin, ViteDevServer } from 'vite'
import { handleAiChat } from './http.js'

type Middlewares = ViteDevServer['middlewares']

export function aiDevPlugin(): Plugin {
  const mount = (app: { middlewares: Middlewares }) => {
    app.middlewares.use('/api/ai/chat', (req, res) => {
      void handleAiChat(req as IncomingMessage, res as ServerResponse)
    })
  }
  return {
    name: 'purecanvas-ai-dev',
    configureServer(server) {
      mount(server)
    },
    configurePreviewServer(server) {
      mount(server)
    },
  }
}
