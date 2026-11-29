import type { ExportBackground, ExportPadding } from "@/store/useUI"
import type { Bounds, Element, TextElement } from "./types"
import { boundsCorners, getBounds } from "./geometry"
import { db } from "./db"
import { fontString, wrapText } from "./text"
import { buildFontEmbedCSS } from "./fonts"

const SVG_NS = "http://www.w3.org/2000/svg"

let sceneRootEl: SVGGElement | null = null
export function registerSceneRoot(el: SVGGElement | null): void {
  sceneRootEl = el
}

export interface BuiltSvg {
  svg: string
  width: number
  height: number
  cssWidth: number
  cssHeight: number
}

/** Resolve an export background (or literal CSS color) to a solid color. */
export function resolveBackgroundColor(
  background: ExportBackground | string | null | undefined
): string {
  if (!background || background === "transparent") return "#ffffff"
  if (background === "theme") {
    return document.documentElement.classList.contains("dark") ? "#0a0a0a" : "#ffffff"
  }
  if (background === "white") return "#ffffff"
  if (background === "black") return "#000000"
  return background
}

function backgroundRect(
  background: ExportBackground | string,
  w: number,
  h: number,
  x: number,
  y: number
): string {
  if (background === "transparent") return ""
  const fill = resolveBackgroundColor(background)
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" />`
}

/** Outer padding presets (world units) offered in the export menu. */
export const EXPORT_PADDINGS: Record<ExportPadding, number> = {
  normal: 48,
  small: 16,
  none: 0,
}

/**
 * Sanitize the scene DOM copy for export, ensuring consistent cross-platform
 * rendering across SVG 1.1 and SVG 2 viewers.
 *
 * The in-app scene DOM contains artifacts that cause inconsistent rendering:
 *
 * 1. **SVG 2 stacking contexts**: `opacity < 1` and `filter` on each element's
 *    group wrapper (`<g>`) create stacking contexts in SVG 2. When some elements
 *    have these (stacking contexts) and others don't, renderers that implement
 *    SVG 2 stacking rules may paint them in a different order than pure document
 *    order — elements on a "high layer" can appear behind others in some apps
 *    but render correctly in others. Fix: move `opacity`/`filter` from the group
 *    wrapper to an inner `<g>` wrapping only the visual content, so the
 *    top-level group has no stacking-context-triggering properties.
 *
 * 2. **In-app interaction artifacts**: `style="pointer-events: auto/none"` and
 *    transparent hit-area `<rect>`/`<line>`/`<path>` elements exist only for
 *    pointer detection in the app and serve no purpose in exported SVG.
 *
 * 3. **Scattered `<defs>`**: Each element renders its own `<defs>` block for
 *    filters, gradients, markers, and clip paths. Hoisting them to a single
 *    root-level `<defs>` is cleaner and avoids issues with definitions inside
 *    rendered content groups.
 */
function sanitizeSceneForExport(wrapper: SVGGElement): { content: string; defs: string } {
  // 1. Hoist all <defs> blocks (filters, gradients, markers, clip paths) to
  //    root-level content. Only collect defs that are inside element groups.
  const hoistedDefs: string[] = []
  wrapper.querySelectorAll("[data-element-id] defs").forEach((defs) => {
    const inner = defs.innerHTML.trim()
    if (inner) hoistedDefs.push(inner)
    defs.remove()
  })

  // 2. Sanitize each element group wrapper.
  wrapper.querySelectorAll("[data-element-id]").forEach((g) => {
    const group = g as SVGGElement

    // Read stacking-context-triggering attributes before stripping them.
    const opacity = group.getAttribute("opacity")
    const filter = group.getAttribute("filter")

    // Remove in-app interaction attributes from the wrapper <g>.
    group.removeAttribute("style")
    group.removeAttribute("opacity")
    group.removeAttribute("filter")

    // Remove transparent hit-area elements and collect visual children.
    // Hit-area elements are identifiable by their transparent fill/stroke:
    // - <rect fill="transparent" pointer-events="all">  (box elements)
    // - <line stroke="transparent"> / <path stroke="transparent">  (line/stroke elements)
    const visualChildren: globalThis.Element[] = []
    Array.from(group.children).forEach((child) => {
      const tag = child.tagName.toLowerCase()
      const isHitArea =
        (tag === "rect" &&
          child.getAttribute("fill") === "transparent" &&
          child.getAttribute("pointer-events") === "all") ||
        ((tag === "line" || tag === "path") &&
          child.getAttribute("stroke") === "transparent")
      if (isHitArea) {
        child.remove()
      } else {
        visualChildren.push(child)
      }
    })

    // If the group had opacity < 1 or a filter, wrap visual content in an inner
    // <g> so the stacking-context trigger is on the inner wrapper (which has no
    // siblings competing for paint order) rather than on the group wrapper
    // (which is a direct sibling of other element groups).
    const hasOpacity = opacity != null && opacity !== "1"
    const hasFilter = filter != null && filter !== "none"
    if (visualChildren.length > 0 && (hasOpacity || hasFilter)) {
      const inner = document.createElementNS(SVG_NS, "g")
      if (hasOpacity) inner.setAttribute("opacity", opacity!)
      if (hasFilter) inner.setAttribute("filter", filter!)
      visualChildren.forEach((child) => inner.appendChild(child))
      group.appendChild(inner)
    }
  })

  return {
    content: wrapper.innerHTML,
    defs: hoistedDefs.length > 0 ? hoistedDefs.join("") : "",
  }
}

/** Axis-aligned visual extent of one element: its (rotated) geometry expanded
 *  for stroke/border thickness, line caps/arrowheads, and drop shadows. */
function elementVisualBox(el: Element): {
  minX: number
  minY: number
  maxX: number
  maxY: number
} {
  const corners = boundsCorners(getBounds(el))
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const c of corners) {
    minX = Math.min(minX, c.x)
    minY = Math.min(minY, c.y)
    maxX = Math.max(maxX, c.x)
    maxY = Math.max(maxY, c.y)
  }

  // Borders/strokes are centered on the path, so half spills past the geometry.
  const strokeWidth = "strokeWidth" in el && typeof el.strokeWidth === "number" ? el.strokeWidth : 0
  let stroke = strokeWidth / 2
  if (el.type === "line" && (el.arrowStart || el.arrowEnd)) {
    stroke += strokeWidth * 2.5 // arrowhead half-height + tip
  }

  // Wrapped text can overflow its box horizontally when a single unbreakable
  // word is wider than the element (wrapText never splits words), and
  // vertically when the box is shorter than the wrapped lines (the box is
  // independent of the text size). Expand the visual box so tight crops
  // don't cut either off.
  let overflow = 0
  let vOverflow = 0
  if (el.type === "text") {
    const font = fontString(el.fontWeight, el.fontSize, el.fontFamily)
    const lines = wrapText(el.text, font, el.width)
    for (const line of lines) {
      if (line.width > el.width) overflow = Math.max(overflow, line.width - el.width)
    }
    vOverflow = Math.max(0, lines.length * el.fontSize * el.lineHeight - el.height)
  }

  // Drop shadow (feDropShadow): stdDeviation = blur / 2, spreading ~3σ each way,
  // plus the directional offset. Rotated boxes blur the rotated offset, so there
  // we fall back to a uniform (safe) expansion.
  let left = 0
  let right = 0
  let top = 0
  let bottom = 0
  const shadow = el.shadow
  if (shadow && el.type !== "stroke") {
    const spread = shadow.blur * 2
    const rotated = el.type !== "line" && el.rotation !== 0
    if (rotated) {
      left = right = top = bottom =
        spread + Math.max(Math.abs(shadow.offsetX), Math.abs(shadow.offsetY))
    } else {
      left = spread + Math.max(0, -shadow.offsetX)
      right = spread + Math.max(0, shadow.offsetX)
      top = spread + Math.max(0, -shadow.offsetY)
      bottom = spread + Math.max(0, shadow.offsetY)
    }
  }

  // A rotated box's overflow direction is unknowable in axis-aligned space,
  // so apply the vertical overflow on every side; otherwise it only spills
  // below the box.
  const spill = el.type === "text" && el.rotation !== 0 ? vOverflow : 0

  return {
    minX: minX - stroke - left - overflow - spill,
    minY: minY - stroke - top - spill,
    maxX: maxX + stroke + right + overflow + spill,
    maxY: maxY + stroke + bottom + vOverflow,
  }
}

/** Axis-aligned world bounds of everything that will actually be drawn,
 *  including strokes/borders and shadows, so tight crops never clip content. */
export function visualBounds(elements: Element[]): Bounds | null {
  const visible = elements.filter((el) => !el.hidden)
  if (visible.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const el of visible) {
    const box = elementVisualBox(el)
    minX = Math.min(minX, box.minX)
    minY = Math.min(minY, box.minY)
    maxX = Math.max(maxX, box.maxX)
    maxY = Math.max(maxY, box.maxY)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, rotation: 0 }
}

export async function buildSvg(
  elements: Element[],
  background: ExportBackground | string,
  padding = 48,
  frame?: Bounds | null
): Promise<BuiltSvg> {
  const b = visualBounds(elements) ?? { x: 0, y: 0, width: 960, height: 640, rotation: 0 }
  // A frame (an artboard/canvas area) crops exactly to that region; otherwise
  // the design is cropped tight to its own content plus the padding preset.
  const minX = frame ? frame.x : b.x - padding
  const minY = frame ? frame.y : b.y - padding
  const width = frame
    ? Math.max(1, Math.round(frame.width))
    : Math.max(1, Math.ceil(b.width + padding * 2))
  const height = frame
    ? Math.max(1, Math.round(frame.height))
    : Math.max(1, Math.ceil(b.height + padding * 2))

  const wrapper = document.createElementNS(SVG_NS, "g")
  if (sceneRootEl) wrapper.innerHTML = sceneRootEl.innerHTML
  // Live-edit animations are transient; never bake their transforms into an
  // export made while the assistant is still working.
  wrapper.querySelectorAll(".agent-anim").forEach((node) => node.removeAttribute("style"))

  // Only the requested elements make it into the export — this also drops
  // in-progress drafts, and for a selection export everything that isn't
  // selected. Filter before inlining image blobs so non-exported images are
  // never read from the database or re-encoded.
  const keep = new Set(elements.map((el) => el.id))
  wrapper.querySelectorAll("[data-element-id]").forEach((node) => {
    const id = node.getAttribute("data-element-id")
    if (!id || !keep.has(id)) node.remove()
  })

  // The dimmed full-photo preview shown while cropping is an on-canvas aid;
  // it must not end up in the exported file.
  wrapper.querySelectorAll("image[data-crop-preview]").forEach((node) => node.remove())

  // Inline raster assets as data URLs so the SVG is self-contained.
  const images = Array.from(wrapper.querySelectorAll("image"))
  await Promise.all(
    images.map(async (img) => {
      const assetId = img.getAttribute("data-asset-id")
      if (!assetId) return
      const asset = await db.assets.get(assetId)
      if (!asset?.blob) return
      const dataUrl = await new Promise<string | null>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null)
        reader.onerror = () => resolve(null)
        reader.readAsDataURL(asset.blob)
      })
      if (dataUrl) {
        img.setAttribute("href", dataUrl)
        img.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", dataUrl)
      }
    })
  )

  const families = Array.from(
    new Set(
      elements
        .filter((e): e is TextElement => e.type === "text")
        .map((e) => e.fontFamily)
        .filter(Boolean)
    )
  )
  let fontCss = ""
  try {
    fontCss = await buildFontEmbedCSS(families)
  } catch {
    fontCss = ""
  }

  // Sanitize the scene DOM for export: strip in-app interaction artifacts,
  // hoist <defs> to root, and prevent SVG 2 stacking-context inconsistencies
  // that cause cross-platform rendering differences.
  const { content, defs: hoistedDefs } = sanitizeSceneForExport(wrapper)
  const bg = backgroundRect(background, width, height, minX, minY)

  const svg = `<svg xmlns="${SVG_NS}" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="${minX} ${minY} ${width} ${height}">${
    fontCss || hoistedDefs
      ? `<defs>${fontCss ? `<style>${fontCss}</style>` : ""}${hoistedDefs}</defs>`
      : ""
  }${bg}${content}</svg>`

  return { svg, width, height, cssWidth: width, cssHeight: height }
}

function svgToDataUrl(svg: string): string {
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg)
}

async function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error("Failed to load SVG"))
    img.src = src
  })
}

/** Canvas limits kept safely under browser caps: Chrome allows ~2^28 total
 * pixels and 65535 per side, mobile Safari less. Exceeding them silently
 * produces blank or failed exports, so clamp instead. */
const MAX_RASTER_PIXELS = 2 ** 27
const MAX_RASTER_DIM = 32767

export async function rasterize(
  built: BuiltSvg,
  mime: "image/png" | "image/webp" | "image/jpeg",
  scale = 2,
  /** Opaque color painted under the artwork, required for JPEG. */
  flatten?: string
): Promise<Blob> {
  const img = await loadImage(svgToDataUrl(built.svg))
  // Clamp the effective scale to what a canvas can actually hold.
  let eff = scale
  const longest = Math.max(built.width, built.height)
  if (longest > 0 && longest * eff > MAX_RASTER_DIM) eff = MAX_RASTER_DIM / longest
  if (built.width * built.height * eff * eff > MAX_RASTER_PIXELS) {
    eff = Math.sqrt(MAX_RASTER_PIXELS / (built.width * built.height))
  }
  if (eff < 1) {
    throw new Error(
      `Artboard is too large to export: ${Math.round(built.width)}×${Math.round(built.height)}px exceeds what the browser can rasterize. Reduce the artboard size.`
    )
  }
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(built.width * eff))
  canvas.height = Math.max(1, Math.round(built.height * eff))
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas not supported")
  if (flatten) {
    ctx.fillStyle = flatten
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  }
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Export failed"))),
      mime,
      mime === "image/png" ? undefined : 0.92
    )
  })
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () =>
      resolve(typeof reader.result === "string" ? reader.result : "")
    reader.onerror = () => reject(new Error("Failed to read image"))
    reader.readAsDataURL(blob)
  })
}

/**
 * Build a multi-page PDF, one slide per page. Pages are embedded as JPEGs so
 * transparency is flattened onto `flatten`.
 */
export async function buildPdf(
  pages: BuiltSvg[],
  flatten: string
): Promise<Blob> {
  if (pages.length === 0) throw new Error("Nothing to export")
  const { jsPDF } = await import("jspdf")
  // CSS pixels are 1/96in, while PDF points are 1/72in.
  const PT_PER_PX = 0.75
  const first = pages[0]
  const doc = new jsPDF({
    unit: "pt",
    format: [first.width * PT_PER_PX, first.height * PT_PER_PX],
    orientation: first.width > first.height ? "landscape" : "portrait",
    compress: true,
  })
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]
    const width = page.width * PT_PER_PX
    const height = page.height * PT_PER_PX
    if (i > 0) {
      doc.addPage([width, height], width > height ? "landscape" : "portrait")
    }
    // 2× rasterization keeps text and edges crisp when printed or zoomed.
    const jpeg = await rasterize(page, "image/jpeg", 2, flatten)
    const data = await blobToDataUrl(jpeg)
    doc.addImage(data, "JPEG", 0, 0, width, height)
  }
  return doc.output("blob")
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function sanitizeFilename(name: string): string {
  return (name || "untitled").replace(/[^a-z0-9-_]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase()
}

export async function copyPngToClipboard(built: BuiltSvg): Promise<void> {
  const blob = await rasterize(built, "image/png", 2)
  const ClipboardItemCtor = (window as unknown as { ClipboardItem?: typeof ClipboardItem })
    .ClipboardItem
  if (!navigator.clipboard || !ClipboardItemCtor) {
    throw new Error("Clipboard image copy not supported in this browser")
  }
  await navigator.clipboard.write([new ClipboardItemCtor({ "image/png": blob })])
}
