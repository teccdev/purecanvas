/// <reference types="node" />
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleAiChat } from '../../server/ai/http.js'

export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleAiChat(req, res)
}
