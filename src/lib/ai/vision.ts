import { buildSvg, rasterize } from "@/lib/exporter"
import { db } from "@/lib/db"
import { useDoc } from "@/store/useDoc"

/** Longest side of a view sent to the model, in pixels. */
const MAX_SIDE = 1024
const JPEG_QUALITY = 0.85

export type ImageView = { url: string } | { error: string }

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

/** Render the open design (artboard frame when enabled) as a JPEG data URL. */
export async function renderDesignView(): Promise<string | null> {
  const doc = useDoc.getState()
  if (doc.elements.length === 0) return null
  const frame = doc.artboard.enabled
    ? {
        x: doc.artboard.x,
        y: doc.artboard.y,
        width: doc.artboard.width,
        height: doc.artboard.height,
        rotation: 0,
      }
    : null
  const built = await buildSvg(doc.elements, "white", 48, frame)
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
  return { url: await shrink(await blobToDataUrl(asset.blob)) }
}
