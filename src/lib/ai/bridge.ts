import { applyOps, getScene, type ApplyResult, type Scene } from "@/lib/ai/protocol"

export interface PureCanvasAgent {
  getScene: () => Scene
  apply: (ops: unknown) => Promise<ApplyResult>
}

declare global {
  interface Window {
    purecanvas?: PureCanvasAgent
  }
}

export function installPureCanvasAgent(): void {
  window.purecanvas = {
    getScene,
    apply: (ops) => applyOps(ops),
  }
}
