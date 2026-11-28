import { useEffect, useRef } from "react"
import { useDoc } from "@/store/useDoc"
import { saveProjectSnapshot } from "@/lib/db"
import { toast } from "@/components/ui/toast"

/** Debounced autosave of the active project into Dexie. */
export function useAutosave() {
  const projectId = useDoc((s) => s.projectId)
  const projectName = useDoc((s) => s.projectName)
  const elements = useDoc((s) => s.elements)
  const camera = useDoc((s) => s.camera)
  const artboard = useDoc((s) => s.artboard)

  // Latest snapshot that hasn't been saved yet, so closing the tab can flush
  // it instead of dropping the last debounce window of edits.
  const pendingRef = useRef<{
    id: string
    snapshot: Parameters<typeof saveProjectSnapshot>[1]
  } | null>(null)
  const saveFailures = useRef(0)

  useEffect(() => {
    if (!projectId) return
    const snapshot = { name: projectName, elements, camera, artboard }
    pendingRef.current = { id: projectId, snapshot }
    const timer = setTimeout(() => {
      void saveProjectSnapshot(projectId, snapshot)
        .then(() => {
          if (pendingRef.current?.id === projectId) pendingRef.current = null
          saveFailures.current = 0
        })
        .catch((err) => {
          // One-off failures (tab suspend races) are expected; a run of them
          // means saving is broken (quota, eviction) and the user should know
          // instead of silently losing every change from here on.
          console.error("Autosave failed", err)
          saveFailures.current += 1
          if (saveFailures.current === 3) {
            toast.add({ title: "Autosave is failing — your latest changes may not be saved" })
          }
        })
    }, 700)
    return () => clearTimeout(timer)
  }, [projectId, projectName, elements, camera, artboard])

  // Flush unsaved changes when the page is being hidden or closed; the 700ms
  // debounce would otherwise drop the tail end of the user's edits.
  useEffect(() => {
    const flush = () => {
      const pending = pendingRef.current
      if (!pending) return
      pendingRef.current = null
      void saveProjectSnapshot(pending.id, pending.snapshot).catch(() => {
        /* nothing more we can do while the page is going away */
      })
    }
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush()
    }
    window.addEventListener("pagehide", flush)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.removeEventListener("pagehide", flush)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [])
}
