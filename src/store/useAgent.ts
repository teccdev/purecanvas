import { create } from "zustand"
import type { Bounds } from "@/lib/types"

export interface AgentMotion {
  from: Bounds
  to: Bounds
  /** False for the first frame, then true so CSS transitions from the delta. */
  run: boolean
  token: number
}

interface AgentState {
  cursor: { x: number; y: number } | null
  visible: boolean
  tap: number
  entering: Record<string, number>
  exiting: Record<string, number>
  motions: Record<string, AgentMotion>
  moveTo: (bounds: Bounds) => void
  hide: (delay?: number) => void
  enter: (id: string) => void
  exit: (id: string) => void
  motion: (id: string, from: Bounds, to: Bounds) => void
  reset: () => void
}

let hideTimer = 0
let motionToken = 0

function centerOf(bounds: Bounds): { x: number; y: number } {
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
}

export const useAgent = create<AgentState>((set, get) => ({
  cursor: null,
  visible: false,
  tap: 0,
  entering: {},
  exiting: {},
  motions: {},

  moveTo: (bounds) => {
    if (hideTimer) {
      window.clearTimeout(hideTimer)
      hideTimer = 0
    }
    const next = centerOf(bounds)
    const current = get().cursor
    // Before/after calls for the same edit should produce one tap, not two.
    if (current && Math.abs(current.x - next.x) < 0.5 && Math.abs(current.y - next.y) < 0.5) {
      set({ visible: true })
      return
    }
    set((state) => ({
      cursor: next,
      visible: true,
      tap: state.tap + 1,
    }))
  },

  hide: (delay = 1400) => {
    if (hideTimer) window.clearTimeout(hideTimer)
    hideTimer = window.setTimeout(() => {
      hideTimer = 0
      set({ visible: false })
    }, delay)
  },

  enter: (id) => {
    set((state) => ({ entering: { ...state.entering, [id]: Date.now() } }))
    window.setTimeout(() => {
      set((state) => {
        if (!(id in state.entering)) return state
        const entering = { ...state.entering }
        delete entering[id]
        return { entering }
      })
    }, 500)
  },

  exit: (id) => {
    set((state) => ({ exiting: { ...state.exiting, [id]: Date.now() } }))
    window.setTimeout(() => {
      set((state) => {
        if (!(id in state.exiting)) return state
        const exiting = { ...state.exiting }
        delete exiting[id]
        return { exiting }
      })
    }, 700)
  },

  motion: (id, from, to) => {
    const token = ++motionToken
    set((state) => ({
      motions: { ...state.motions, [id]: { from, to, run: false, token } },
    }))
    // Two frames let the browser paint the starting delta before transitioning.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const current = get().motions[id]
        if (!current || current.token !== token) return
        set((state) => ({
          motions: { ...state.motions, [id]: { ...current, run: true } },
        }))
      })
    })
    window.setTimeout(() => {
      const current = get().motions[id]
      if (!current || current.token !== token) return
      set((state) => {
        if (state.motions[id]?.token !== token) return state
        const motions = { ...state.motions }
        delete motions[id]
        return { motions }
      })
    }, 650)
  },

  reset: () => {
    if (hideTimer) {
      window.clearTimeout(hideTimer)
      hideTimer = 0
    }
    set({ cursor: null, visible: false, entering: {}, exiting: {}, motions: {} })
  },
}))
