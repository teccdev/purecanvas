import { slideFrame, slideTotal } from "@/lib/artboard"
import { buildSvg, rasterize } from "@/lib/exporter"
import { db } from "@/lib/db"
import { useDoc } from "@/store/useDoc"

/** Longest side of a view sent to the model, in pixels. */
const MAX_SIDE = 1024
const JPEG_QUALITY = 0.85
/** Slides attached per message; a very large deck is described, not pictured. */
const MAX_SLIDE_VIEWS = 8

export type ImageView = { url: string } | { error: string }

export interface DesignView {
  label: string
  url: string
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "")
    reader.onerror = () => reject(new Error("Could not read image"))
    reader.readAsDataURL(blob)
  })
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error("Could not load image"))
    img.src = src
  })
}

/** Downscale to a model-friendly JPEG on a white background. */
async function shrink(dataUrl: string): Promise<string> {
  const img = await loadImage(dataUrl)
  const longest = Math.max(img.naturalWidth, img.naturalHeight) || 1
  const scale = Math.min(1, MAX_SIDE / longest)
  const width = Math.max(1, Math.round(img.naturalWidth * scale))
  const height = Math.max(1, Math.round(img.naturalHeight * scale))
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")
  if (!ctx) return dataUrl
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(img, 0, 0, width, height)
  return canvas.toDataURL("image/jpeg", JPEG_QUALITY)
}

async function renderFrame(
  x: number,
  y: number,
  width: number,
  height: number,
): Promise<string> {
  const doc = useDoc.getState()
  const built = await buildSvg(doc.elements, "white", 0, { x, y, width, height, rotation: 0 })
  const blob = await rasterize(built, "image/jpeg", 1, "#ffffff")
  return shrink(await blobToDataUrl(blob))
}

/**
 * Render the open design. With slides on, every slide gets its own picture so
 * the model can see content on later slides instead of only the first frame.
 */
export async function renderDesignViews(): Promise<DesignView[]> {
  const doc = useDoc.getState()
  if (doc.elements.length === 0) return []
  const a = doc.artboard
  if (a.enabled && a.slides) {
    const total = slideTotal(a)
    const shown = Math.min(total, MAX_SLIDE_VIEWS)
    const views: DesignView[] = []
    for (let i = 0; i < shown; i++) {
      const frame = slideFrame(a, i)
      views.push({
        label: `Slide ${i + 1} of ${total}`,
        url: await renderFrame(frame.x, frame.y, frame.width, frame.height),
      })
    }
    if (total > shown) {
      views.push({
        label: `Slides ${shown + 1}–${total} are not pictured`,
        url: "",
      })
    }
    return views
  }
  const frame = a.enabled ? { x: a.x, y: a.y, width: a.width, height: a.height } : null
  const url = frame
    ? await renderFrame(frame.x, frame.y, frame.width, frame.height)
    : await renderDesignFrame()
  return url ? [{ label: "Rendered design", url }] : []
}

/** The whole content area (no artboard frame), used when no canvas area is on. */
async function renderDesignFrame(): Promise<string> {
  const doc = useDoc.getState()
  const built = await buildSvg(doc.elements, "white", 48, null)
  const blob = await rasterize(built, "image/jpeg", 1, "#ffffff")
  return shrink(await blobToDataUrl(blob))
}

/**
 * Render one placed image. Accepts the element id (what the scene shows) or,
 * as a fallback, the asset id itself.
 */
export async function renderImageView(id: string): Promise<ImageView> {
  const element = useDoc.getState().elements.find((el) => el.id === id)
  if (!element) return { error: `No element with id ${id}. Pass an image element id.` }
  if (element.type !== "image") {
    return { error: `Element ${id} is a ${element.type}, not an image.` }
  }
  const asset = await db.assets.get(element.assetId)
  if (!asset?.blob) return { error: `That image element (${id}) has no stored picture.` }
  try {
    return { url: await shrink(await blobToDataUrl(asset.blob)) }
  } catch {
    return { error: `That image element (${id}) could not be rendered.` }
  }
}
