import { MAX_SLIDES, normalizeArtboard, slideFrame, slideTotal } from "@/lib/artboard"
import { createImageElement } from "@/lib/assets"
import { boundsOfPoints, getBounds } from "@/lib/geometry"
import { dissolveSingletonGroups, remapGroupIds } from "@/lib/groups"
import { resolveLucideName, resolveMaterialName, sanitizeSvgMarkup } from "@/lib/icons"
import { ensureFontLoaded } from "@/lib/fonts"
import { uid } from "@/lib/id"
import { translateElement } from "@/lib/transform"
import { useDoc } from "@/store/useDoc"
import { useUI } from "@/store/useUI"
import type {
  Artboard,
  Bounds,
  Camera,
  Element,
  ElementType,
  GradientFill,
  GradientStop,
  IconLib,
  LineElement,
  Shadow,
  ShapeKind,
  StrokeElement,
  StrokePoint,
} from "@/lib/types"

export const MAX_OPS = 60
const STROKE_SAMPLE_AT = 24
const SCENE_LIMIT = 100_000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const SHAPE_KINDS = new Set<ShapeKind>(["rect", "ellipse", "triangle", "diamond", "star", "hexagon"])
const ICON_LIBS = new Set<IconLib>(["lucide", "material"])

const BASE_FIELDS = new Set([
  "x",
  "y",
  "width",
  "height",
  "rotation",
  "opacity",
  "name",
  "hidden",
  "locked",
  "shadow",
  "groupName",
])

const TYPE_FIELDS: Record<ElementType, string[]> = {
  text: ["text", "fontFamily", "fontSize", "fontWeight", "color", "align", "lineHeight", "stroke", "strokeWidth"],
  image: ["radius", "stroke", "strokeWidth"],
  line: ["x1", "y1", "x2", "y2", "strokeWidth", "color", "arrowStart", "arrowEnd", "rounded"],
  shape: ["shape", "fill", "gradient", "stroke", "strokeWidth", "filled", "radius"],
  icon: ["lib", "name", "color", "strokeWidth", "filled", "fill", "rounded"],
  stroke: ["points", "color", "strokeWidth", "variant"],
  svg: ["markup", "viewBox"],
}

const ARTBOARD_FIELDS = new Set([
  "enabled",
  "x",
  "y",
  "width",
  "height",
  "background",
  "slides",
  "slideCount",
  "slideAxis",
])

export interface SlideInfo {
  index: number
  x: number
  y: number
  width: number
  height: number
}

export interface LocalBounds {
  /** Position and size relative to the slide's top-left. */
  x: number
  y: number
  width: number
  height: number
}

export interface Scene {
  /** Painting order: `layer` 0 is the bottom element. */
  elements: Array<Element & { layer: number; slide?: number | null; local?: LocalBounds }>
  artboard: Artboard
  /** World-space frames, present only when the artboard is in slides mode. */
  slides?: SlideInfo[]
  camera: Camera
}

export interface ApplyIssue {
  index: number
  message: string
}

export interface ApplyResult {
  ok: boolean
  applied: number
  errors: ApplyIssue[]
  createdIds: string[]
}

const SCHEMA = `You edit a PureCanvas design by returning JSON only, in this shape:
{"say":"short status for the user","ops":[]}

At most ${MAX_OPS} operations. Do not invent fields. Locked elements cannot be edited.
Coordinates are world units. Later elements paint on top. Ids are strings you may omit on create. Ignore the camera; it is not part of the design.

Operations:
- {"op":"update","id":"...","patch":{}} — patch stored fields of that element. Include layer to reorder it, or slide to move it to another slide. With slide, patch x and y are measured from that slide's top-left; without slide they are world coordinates.
- {"op":"align","ids":["..."],"slide":0,"horizontal":"left|center|right","vertical":"top|center|bottom","margin":64,"offsetX":0,"offsetY":40} — move the group so its combined box is centered or edge-aligned on that slide. horizontal and vertical default to center. margin insets edge alignment. offsets nudge after alignment. slide is 0-based.
- {"op":"add","type":"text|shape|line|icon|stroke", ...fields} — omitted style fields use the current tool defaults. layer / slide / width / height / x / y are accepted.
- {"op":"remove","ids":["..."]}
- {"op":"duplicate","ids":["..."]}
- {"op":"reorder","ids":["..."],"dir":"up|down|top|bottom"}
- {"op":"group","ids":["..."],"name":"Group"}
- {"op":"ungroup","ids":["..."]}
- {"op":"artboard","patch":{"width":1920,"height":1080,"background":"#ffffff","slides":false,"slideCount":1,"slideAxis":"horizontal"}}
- {"op":"svg","markup":"<svg viewBox=\\"0 0 100 100\\">...</svg>","x":0,"y":0,"width":240,"height":180}
- {"op":"image","href":"https://... or data:image/...","x":0,"y":0,"width":320,"height":180} — also accepts opacity, rotation, radius, stroke, strokeWidth, shadow, layer, and slide.
- {"op":"search","q":"mountains at sunset","type":"photo|illustration|vector","count":6} — in the in-app chat, searches Pixabay stock images and returns real image URLs in the next turn. Other operations in the same reply are applied before the results return. Then add a photo with the image operation using that exact URL. Never invent stock image URLs.
- {"op":"view","target":"canvas"} or {"op":"view","target":"image","id":"..."} — ask to see a rendered picture of the whole design or of one image element in detail. Use the element id of the image (not its assetId). Rendered pictures are already attached to every user message when the model can see images, so request a view mainly for a specific image element or after a large change. A view is rendered after the other operations in the same reply are applied, so it shows your changes. At most two views per message.

Layers: each element in the scene has a layer index. 0 is the bottom, the highest index paints on top. Use layer in an update patch, or on an add, image, or svg operation, to control overlap (for example, put a background at layer 0).

Slides: when the artboard has slides enabled, the scene includes a slides array with the world-space frame of every slide. Each element has a slide index (0-based: 0 is the first slide, or null when it sits outside every slide) and, when it is on a slide, a local {x, y, width, height} measured from that slide's top-left. Slides flow left to right (or top to bottom) with a 64px gap, so each slide is a separate area of the world. To build a deck:
- turn slides on and set the count in the same patch if needed: {"op":"artboard","patch":{"slides":true,"slideCount":5}}
- on an add, image, or svg operation give slide and measure x and y from that slide's top-left. With no x or y, the element is centered in that slide.
- on an update patch, slide moves the element to that slide while keeping its relative position. If the patch also contains x or y, those are measured from the target slide's top-left; an omitted axis keeps its current offset.
- never pass slide-local x or y without slide: they are world coordinates and will land on or near the first slide.
- prefer align for centering and edges. It is 0-based too: slide 3 is the fourth slide. To center a 200x80 object horizontally on the fourth slide, 40px below center: {"op":"align","ids":["..."],"slide":3,"horizontal":"center","vertical":"center","offsetY":40}
- keep all of a slide's content inside that slide, ideally with a 64px margin.
For a large deck, finish each slide completely before starting the next. If the operation limit would be exceeded, stop and name the slides that are still empty in say.

Design sense: you are the designer, not just an operator. Look at the rendered slides and each element's local bounds before deciding.
- Existing objects are part of the composition. When the user asks you to use one, or asks for a polished result, move and resize it as needed. Never leave a logo or image at the random spot where it was dropped.
- A placed logo is usually 8-15% of the slide width and sits on a margin or in the header. Scale and align it in the same reply.
- If an object is slightly off-center, align it. If the user asks for something slightly below center, give align an offsetY instead of centering exactly.
- Use consistent margins and spacing, and keep changes relevant. Do not redesign unrelated content.

Element fields:
- common: x, y, width, height, rotation, opacity (0-1), name, hidden, locked, shadow {color, blur, offsetX, offsetY, opacity}, groupName
- text: text, fontFamily, fontSize, fontWeight, color, align (left|center|right), lineHeight, stroke, strokeWidth
- shape: shape (rect|ellipse|triangle|diamond|star|hexagon), fill, gradient {type:linear|radial, angle, stops:[{offset, color}]}, stroke, strokeWidth, filled, radius
- line: x1, y1, x2, y2, strokeWidth, color, arrowStart, arrowEnd, rounded. The box is derived from the endpoints.
- icon: lib (lucide|material), name, color, strokeWidth, filled, fill, rounded. Lucide names are PascalCase (ArrowRight); kebab-case, snake_case, and spaces are accepted. Material names are snake_case (arrow_forward).
- stroke: points [{x, y, pressure?}] in world space, color, strokeWidth, variant (pen|highlighter). A stroke longer than ${STROKE_SAMPLE_AT} points is sampled (first 8 and last 4). Omit points from a patch unless you intend to replace the whole stroke.
- svg: markup, viewBox. Scripts, foreignObject, event handlers, and remote URLs are removed.
- image: radius, stroke, strokeWidth. Pixels stay in the browser; use the image operation to add one. Do not invent assetId.

x and y are the top-left of the box, except a line's position comes from its endpoints. Say is one short sentence. Do every part of the request; do not silently drop slides, text, or images. If a part cannot be done, say so in say. If nothing should change, return an empty ops array.`

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function num(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  if (value < min || value > max) return null
  return value
}

function textValue(value: unknown, max: number, newlines = false): string | null {
  if (typeof value !== "string") return null
  let out = ""
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code === 0 || code === 127) continue
    if (code < 32 && !(newlines && (ch === "\n" || ch === "\t"))) continue
    out += ch
    if (out.length >= max) break
  }
  return out
}

function fieldAllowed(type: ElementType, key: string): boolean {
  if (type === "stroke" && (key === "width" || key === "height" || key === "rotation")) return false
  if (BASE_FIELDS.has(key)) return true
  return TYPE_FIELDS[type].includes(key)
}

function parseShadow(value: unknown): Shadow | null | "bad" {
  if (value === null) return null
  if (!isRecord(value)) return "bad"
  const allowed = new Set(["color", "blur", "offsetX", "offsetY", "opacity"])
  if (Object.keys(value).some((key) => !allowed.has(key))) return "bad"
  const color = textValue(value.color, 40)
  const blur = num(value.blur, 0, 400)
  const offsetX = num(value.offsetX, -2000, 2000)
  const offsetY = num(value.offsetY, -2000, 2000)
  const opacity = num(value.opacity, 0, 1)
  if (!color || blur == null || offsetX == null || offsetY == null || opacity == null) return "bad"
  return { color, blur, offsetX, offsetY, opacity }
}

function parseGradient(value: unknown): GradientFill | null | "bad" {
  if (value === null) return null
  if (!isRecord(value)) return "bad"
  if (Object.keys(value).some((key) => !["type", "angle", "stops"].includes(key))) return "bad"
  if (value.type !== "linear" && value.type !== "radial") return "bad"
  const angle = num(value.angle ?? 0, -3600, 3600)
  if (angle == null || !Array.isArray(value.stops) || value.stops.length < 2 || value.stops.length > 8) {
    return "bad"
  }
  const stops: GradientStop[] = []
  for (const stop of value.stops) {
    if (!isRecord(stop) || Object.keys(stop).some((key) => key !== "offset" && key !== "color")) return "bad"
    const offset = num(stop.offset, 0, 1)
    const color = textValue(stop.color, 40)
    if (offset == null || !color) return "bad"
    stops.push({ offset, color })
  }
  return { type: value.type, angle, stops }
}

function parsePoints(value: unknown): StrokePoint[] | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > 5000) return null
  const points: StrokePoint[] = []
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some((key) => !["x", "y", "pressure"].includes(key))) return null
    const x = num(item.x, -1e6, 1e6)
    const y = num(item.y, -1e6, 1e6)
    if (x == null || y == null) return null
    const point: StrokePoint = { x, y }
    if ("pressure" in item) {
      const pressure = num(item.pressure, 0, 1)
      if (pressure == null) return null
      point.pressure = pressure
    }
    points.push(point)
  }
  return points
}

function assignField(el: Element, key: string, value: unknown): string | null {
  const box = el as unknown as Record<string, unknown>
  const numberField = (min: number, max: number) => {
    const next = num(value, min, max)
    if (next == null) return `Invalid ${key}.`
    box[key] = next
    return null
  }
  const colorField = () => {
    const next = textValue(value, 40)
    if (!next) return `Invalid ${key}.`
    box[key] = next
    return null
  }
  switch (key) {
    case "x":
    case "y":
    case "x1":
    case "y1":
    case "x2":
    case "y2":
      return numberField(-1e6, 1e6)
    case "width":
    case "height":
      return numberField(el.type === "line" ? 0 : 1, 20000)
    case "rotation":
      return numberField(-3600, 3600)
    case "opacity":
      return numberField(0, 1)
    case "fontSize":
      return numberField(1, 512)
    case "fontWeight": {
      const next = num(value, 100, 900)
      if (next == null) return "Invalid fontWeight."
      box.fontWeight = Math.round(next)
      return null
    }
    case "lineHeight":
      return numberField(0.5, 4)
    case "strokeWidth":
    case "radius":
    case "blur":
      return numberField(0, key === "radius" ? 5000 : 400)
    case "name":
    case "groupName": {
      const next = textValue(value, 80)
      if (next == null) return `Invalid ${key}.`
      box[key] = next
      return null
    }
    case "fontFamily": {
      const next = textValue(value, 80)
      if (!next) return "Invalid fontFamily."
      box.fontFamily = next
      return null
    }
    case "text": {
      const next = textValue(value, 20000, true)
      if (next == null) return "Invalid text."
      box.text = next
      return null
    }
    case "color":
    case "fill":
    case "stroke":
      return colorField()
    case "align":
      if (value !== "left" && value !== "center" && value !== "right") return "Invalid align."
      box.align = value
      return null
    case "shape":
      if (typeof value !== "string" || !SHAPE_KINDS.has(value as ShapeKind)) return "Invalid shape."
      box.shape = value
      return null
    case "lib":
      if (typeof value !== "string" || !ICON_LIBS.has(value as IconLib)) return "Invalid icon library."
      box.lib = value
      return null
    case "variant":
      if (value !== "pen" && value !== "highlighter") return "Invalid stroke variant."
      box.variant = value
      return null
    case "hidden":
    case "locked":
    case "filled":
    case "rounded":
    case "arrowStart":
    case "arrowEnd":
      if (typeof value !== "boolean") return `Invalid ${key}.`
      box[key] = value
      return null
    case "shadow": {
      const shadow = parseShadow(value)
      if (shadow === "bad") return "Invalid shadow."
      box.shadow = shadow
      return null
    }
    case "gradient": {
      const gradient = parseGradient(value)
      if (gradient === "bad") return "Invalid gradient."
      box.gradient = gradient
      return null
    }
    case "points": {
      const points = parsePoints(value)
      if (!points) return "Invalid points."
      box.points = points
      return null
    }
    case "markup": {
      if (typeof value !== "string") return "Invalid SVG markup."
      const clean = sanitizeSvgMarkup(value)
      if (!clean) return "SVG markup could not be used."
      box.markup = clean.markup
      box.viewBox = clean.viewBox
      return null
    }
    case "viewBox": {
      const next = textValue(value, 80)
      if (!next || !/^[\d.\s,+-]+$/.test(next)) return "Invalid viewBox."
      box.viewBox = next
      return null
    }
    default:
      return `Unknown field "${key}".`
  }
}

function syncLine(el: LineElement): LineElement {
  const x = Math.min(el.x1, el.x2)
  const y = Math.min(el.y1, el.y2)
  return { ...el, x, y, width: Math.abs(el.x2 - el.x1), height: Math.abs(el.y2 - el.y1) }
}

function finishLine(prev: LineElement, next: LineElement, patch: Record<string, unknown>): LineElement {
  const ends = ["x1", "y1", "x2", "y2"].some((key) => key in patch)
  const boxMoved = ["x", "y", "width", "height"].some((key) => key in patch)
  if (ends || !boxMoved) return syncLine(next)
  const sizeChanged = next.width !== prev.width || next.height !== prev.height
  if (!sizeChanged) {
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    return syncLine({
      ...next,
      x1: prev.x1 + dx,
      y1: prev.y1 + dy,
      x2: prev.x2 + dx,
      y2: prev.y2 + dy,
    })
  }
  const horizontal = Math.abs(prev.x2 - prev.x1) >= Math.abs(prev.y2 - prev.y1)
  if (horizontal) {
    const y = next.y + next.height / 2
    return syncLine({ ...next, x1: next.x, x2: next.x + next.width, y1: y, y2: y })
  }
  const x = next.x + next.width / 2
  return syncLine({ ...next, y1: next.y, y2: next.y + next.height, x1: x, x2: x })
}

function placeStroke(el: StrokeElement): StrokeElement {
  const bounds = boundsOfPoints(el.points)
  return {
    ...el,
    x: bounds.x,
    y: bounds.y,
    width: Math.max(1, bounds.width),
    height: Math.max(1, bounds.height),
  }
}

function viewCenter(): { x: number; y: number } {
  const { camera } = useDoc.getState()
  const zoom = camera.zoom || 1
  return {
    x: (window.innerWidth / 2 - camera.x) / zoom,
    y: (window.innerHeight / 2 - camera.y) / zoom,
  }
}

function freshId(requested: unknown, elements: Element[]): string | { error: string } {
  if (requested == null || requested === "") return uid()
  if (typeof requested !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(requested)) {
    return { error: "Invalid id." }
  }
  if (elements.some((el) => el.id === requested)) return { error: `Id ${requested} already exists.` }
  return requested
}

function idList(value: unknown, single: unknown): string[] | { error: string } {
  const raw = value ?? (single != null ? [single] : null)
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) return { error: "Expected a list of ids." }
  if (!raw.every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(id))) {
    return { error: "Invalid id." }
  }
  return raw
}

function requireIds(elements: Element[], ids: string[]): Element[] | string {
  const found: Element[] = []
  for (const id of ids) {
    const el = elements.find((item) => item.id === id)
    if (!el) return `No element with id ${id}.`
    found.push(el)
  }
  if (found.some((el) => el.locked)) return "That element is locked."
  return found
}

function reorderElements(elements: Element[], ids: string[], dir: "up" | "down" | "top" | "bottom"): Element[] {
  const idSet = new Set(ids)
  if (dir === "top" || dir === "bottom") {
    const selected = elements.filter((el) => idSet.has(el.id))
    const rest = elements.filter((el) => !idSet.has(el.id))
    return dir === "top" ? [...rest, ...selected] : [...selected, ...rest]
  }
  const next = [...elements]
  if (dir === "up") {
    for (let i = next.length - 2; i >= 0; i--) {
      if (idSet.has(next[i].id) && !idSet.has(next[i + 1].id)) {
        const tmp = next[i]
        next[i] = next[i + 1]
        next[i + 1] = tmp
      }
    }
  } else {
    for (let i = 1; i < next.length; i++) {
      if (idSet.has(next[i].id) && !idSet.has(next[i - 1].id)) {
        const tmp = next[i]
        next[i] = next[i - 1]
        next[i - 1] = tmp
      }
    }
  }
  return next
}

function omit(raw: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!keys.includes(key)) next[key] = value
  }
  return next
}

function buildElement(raw: Record<string, unknown>, elements: Element[]): Element | string {
  const type = raw.type
  if (type !== "text" && type !== "shape" && type !== "line" && type !== "icon" && type !== "stroke") {
    return 'add supports text, shape, line, icon, or stroke. Use the svg or image operation for those.'
  }
  for (const key of Object.keys(raw)) {
    if (key === "id" || key === "type") continue
    if (!fieldAllowed(type, key)) return `Unknown field "${key}".`
  }
  const id = freshId(raw.id, elements)
  if (typeof id !== "string") return id.error
  const defaults = useUI.getState().defaults
  const center = viewCenter()
  const shadow = "shadow" in raw ? parseShadow(raw.shadow) : (defaults.shadow ?? null)
  if (shadow === "bad") return "Invalid shadow."

  const base = {
    id,
    rotation: 0,
    opacity: 1,
    shadow,
  }

  let element: Element
  if (type === "text") {
    const fontSize = typeof raw.fontSize === "number" ? raw.fontSize : defaults.fontSize
    const width = typeof raw.width === "number" ? raw.width : 280
    const height = typeof raw.height === "number" ? raw.height : fontSize * 1.3
    element = {
      ...base,
      type,
      text: "Text",
      x: center.x - width / 2,
      y: center.y - height / 2,
      width,
      height,
      fontFamily: defaults.fontFamily,
      fontSize,
      fontWeight: defaults.fontWeight,
      color: defaults.color,
      align: defaults.textAlign,
      lineHeight: 1.3,
      stroke: defaults.textStroke,
      strokeWidth: defaults.textStrokeWidth,
    }
  } else if (type === "shape") {
    const width = typeof raw.width === "number" ? raw.width : 140
    const height = typeof raw.height === "number" ? raw.height : 140
    element = {
      ...base,
      type,
      shape: defaults.shapeKind,
      x: center.x - width / 2,
      y: center.y - height / 2,
      width,
      height,
      fill: defaults.fill,
      gradient: defaults.gradient,
      stroke: defaults.color,
      strokeWidth: defaults.strokeWidth,
      filled: defaults.filled,
      radius: defaults.cornerRadius,
    }
  } else if (type === "line") {
    element = syncLine({
      ...base,
      type,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      x1: center.x - 80,
      y1: center.y,
      x2: center.x + 80,
      y2: center.y,
      strokeWidth: defaults.strokeWidth,
      color: defaults.color,
      arrowStart: defaults.arrowStart,
      arrowEnd: defaults.arrowEnd,
      rounded: defaults.lineRounded,
    })
  } else if (type === "icon") {
    const size = typeof raw.width === "number" ? raw.width : 96
    element = {
      ...base,
      type,
      x: center.x - size / 2,
      y: center.y - size / 2,
      width: size,
      height: typeof raw.height === "number" ? raw.height : size,
      lib: defaults.iconLib,
      name: defaults.iconName,
      color: defaults.color,
      strokeWidth: defaults.iconStrokeWidth,
      filled: defaults.iconFilled,
      fill: defaults.iconFill,
      rounded: defaults.iconRounded,
    }
  } else {
    const points = parsePoints(raw.points)
    if (!points) return "A stroke needs at least two points."
    const variant = raw.variant === "highlighter" ? "highlighter" : "pen"
    element = placeStroke({
      ...base,
      type: "stroke",
      points,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      color: variant === "highlighter" ? defaults.fill : defaults.color,
      strokeWidth: variant === "highlighter" ? defaults.highlighterWidth : defaults.penWidth,
      variant,
    })
  }

  const beforePatch = structuredClone(element)
  const patch = omit(raw, ["id", "type"])
  if (element.type === "stroke") delete patch.points
  const problem = applyPatch(element, patch)
  if (problem) return problem
  if (element.type === "text") ensureFontLoaded(element.fontFamily, [element.fontWeight])
  if (element.type === "line" && beforePatch.type === "line") return finishLine(beforePatch, element, patch)
  if (element.type === "stroke") return placeStroke(element)
  return element
}

function applyPatch(el: Element, patch: Record<string, unknown>): string | null {
  if ("markup" in patch && "viewBox" in patch) delete patch.viewBox
  for (const [key, value] of Object.entries(patch)) {
    if (!fieldAllowed(el.type, key)) return `Unknown field "${key}".`
    const problem = assignField(el, key, value)
    if (problem) return problem
  }
  if (el.type === "icon" && ("name" in patch || "lib" in patch)) {
    const resolved = el.lib === "lucide" ? resolveLucideName(el.name) : resolveMaterialName(el.name)
    if (!resolved) {
      return el.lib === "lucide"
        ? "Unknown Lucide icon. Use a PascalCase name such as ArrowRight."
        : "Unknown Material icon name."
    }
    el.name = resolved
  }
  return null
}

function elementCenter(el: Element): { x: number; y: number } {
  return { x: el.x + el.width / 2, y: el.y + el.height / 2 }
}

/** Slide containing the element's center, or null when it sits outside all. */
function slideIndexAt(a: Artboard, el: Element): number | null {
  if (!a.slides) return null
  const center = elementCenter(el)
  const total = slideTotal(a)
  for (let i = 0; i < total; i++) {
    const frame = slideFrame(a, i)
    if (
      center.x >= frame.x &&
      center.x <= frame.x + frame.width &&
      center.y >= frame.y &&
      center.y <= frame.y + frame.height
    ) {
      return i
    }
  }
  return null
}

/** Move an element to a slide, keeping its position relative to its own slide. */
function moveToSlide(el: Element, a: Artboard, target: number): Element {
  const frame = slideFrame(a, target)
  const from = slideIndexAt(a, el)
  let rx = 0.5
  let ry = 0.5
  if (from != null) {
    const source = slideFrame(a, from)
    const center = elementCenter(el)
    rx = (center.x - source.x) / source.width
    ry = (center.y - source.y) / source.height
  }
  const center = elementCenter(el)
  return translateElement(
    el,
    frame.x + rx * frame.width - center.x,
    frame.y + ry * frame.height - center.y,
  )
}

function slideValue(raw: unknown, a: Artboard): number | null {
  if (!a.slides) return null
  const index = num(raw, 0, MAX_SLIDES - 1)
  if (index == null || index >= slideTotal(a)) return null
  return Math.floor(index)
}

function unionBoundsOf(bounds: Bounds[]): Bounds {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const b of bounds) {
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.width)
    maxY = Math.max(maxY, b.y + b.height)
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0, rotation: 0 }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, rotation: 0 }
}

function applyUpdate(
  elements: Element[],
  artboard: Artboard,
  id: unknown,
  patch: Record<string, unknown>,
): string | "noop" {
  if (typeof id !== "string") return "Update needs an id."
  const index = elements.findIndex((el) => el.id === id)
  if (index < 0) return `No element with id ${id}.`
  const current = elements[index]
  if (current.locked) return "That element is locked."
  if (Object.keys(patch).length === 0) return "Update needs a patch."
  // `layer` and `slide` are pseudo-fields: they move the element instead of
  // being stored, so they are stripped before the normal patch is applied.
  const hasLayer = "layer" in patch
  const layerValue = hasLayer ? num(patch.layer, 0, 100_000) : null
  if (hasLayer && layerValue == null) return "Invalid layer."
  const hasSlide = "slide" in patch
  const targetSlide = hasSlide ? slideValue(patch.slide, artboard) : null
  if (hasSlide && targetSlide == null) return "Invalid slide."
  // With a slide, update x/y are slide-relative, matching add/image/svg. That
  // is what the model means when it says "center this on slide 4"; treating
  // them as world coordinates put objects under slide 1.
  const hasX = "x" in patch
  const hasY = "y" in patch
  const localX = hasSlide && hasX ? num(patch.x, -1e6, 1e6) : null
  const localY = hasSlide && hasY ? num(patch.y, -1e6, 1e6) : null
  if (hasSlide && hasX && localX == null) return "Invalid x."
  if (hasSlide && hasY && localY == null) return "Invalid y."
  const stored = { ...patch }
  delete stored.layer
  delete stored.slide
  if (hasSlide) {
    if (hasX) delete stored.x
    if (hasY) delete stored.y
  }
  const before = JSON.stringify(current)
  let next = structuredClone(current)
  const strokeOrigin = next.type === "stroke" ? { x: next.x, y: next.y } : null
  const problem = applyPatch(next, stored)
  if (problem) return problem
  if (next.type === "line") next = finishLine(current as LineElement, next, stored)
  if (next.type === "stroke") {
    if (!("points" in stored) && strokeOrigin && (next.x !== strokeOrigin.x || next.y !== strokeOrigin.y)) {
      const dx = next.x - strokeOrigin.x
      const dy = next.y - strokeOrigin.y
      next = placeStroke({
        ...next,
        points: next.points.map((point) => ({ ...point, x: point.x + dx, y: point.y + dy })),
      })
    } else {
      next = placeStroke(next)
    }
  }
  if (next.type === "text") ensureFontLoaded(next.fontFamily, [next.fontWeight])
  if (targetSlide != null) {
    if (hasX || hasY) {
      const frame = slideFrame(artboard, targetSlide)
      const from = slideIndexAt(artboard, next)
      const fromFrame = from == null ? null : slideFrame(artboard, from)
      const bounds = getBounds(next)
      // Keep an omitted axis at its current offset; an element that was not on
      // a slide is centered on that axis instead of being double-offset.
      const relX = fromFrame ? bounds.x - fromFrame.x : (frame.width - bounds.width) / 2
      const relY = fromFrame ? bounds.y - fromFrame.y : (frame.height - bounds.height) / 2
      const targetX = frame.x + (hasX ? localX! : relX)
      const targetY = frame.y + (hasY ? localY! : relY)
      next = translateElement(next, targetX - bounds.x, targetY - bounds.y)
    } else {
      next = moveToSlide(next, artboard, targetSlide)
    }
  }
  const target = layerValue == null ? index : Math.min(Math.floor(layerValue), elements.length - 1)
  if (JSON.stringify(next) === before && target === index) return "noop"
  elements[index] = next
  if (target !== index) {
    const [moved] = elements.splice(index, 1)
    elements.splice(target, 0, moved)
  }
  if ("groupName" in patch && next.groupId) {
    for (let i = 0; i < elements.length; i++) {
      if (elements[i].groupId === next.groupId) {
        elements[i] = { ...elements[i], groupName: next.groupName }
      }
    }
  }
  return "ok"
}

function imageHref(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 12_000_000) return null
  if (/^data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(value)) return value
  try {
    const url = new URL(value)
    if (url.protocol !== "https:") return null
    return url.toString()
  } catch {
    return null
  }
}

async function fetchImageBlob(href: string): Promise<Blob> {
  const response = await fetch(href, { credentials: "omit", signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error("fetch failed")
  const claimed = Number(response.headers.get("content-length") || 0)
  if (claimed > MAX_IMAGE_BYTES) throw new Error("too large")
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("too large")
  const type = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png"
  if (!type.startsWith("image/") && type !== "application/octet-stream") throw new Error("not an image")
  return new Blob([bytes], { type: type.startsWith("image/") ? type : "image/png" })
}

function summarize(el: Element): Element {
  if (el.type !== "stroke" || el.points.length <= STROKE_SAMPLE_AT) return el
  return { ...el, points: [...el.points.slice(0, 8), ...el.points.slice(-4)] }
}

export function getScene(): Scene {
  const doc = useDoc.getState()
  const a = doc.artboard
  const slides = a.slides
    ? Array.from({ length: slideTotal(a) }, (_, index) => {
        const frame = slideFrame(a, index)
        return { index, x: frame.x, y: frame.y, width: frame.width, height: frame.height }
      })
    : undefined
  return {
    elements: doc.elements.map((el, layer) => {
      const slide = a.slides ? slideIndexAt(a, el) : null
      const frame = slide == null ? null : slideFrame(a, slide)
      return {
        ...summarize(structuredClone(el)),
        layer,
        ...(a.slides ? { slide } : {}),
        ...(frame
          ? {
              local: {
                x: el.x - frame.x,
                y: el.y - frame.y,
                width: el.width,
                height: el.height,
              },
            }
          : {}),
      }
    }),
    artboard: structuredClone(a),
    ...(slides ? { slides } : {}),
    camera: { ...doc.camera },
  }
}

export function buildSystemPrompt(skill = ""): string {
  const scene = getScene()
  // The camera is screen state, not design state; leaving it in the prompt
  // invites the model to reason about view-space instead of slide coordinates.
  let payload: Record<string, unknown> = {
    elements: scene.elements,
    artboard: scene.artboard,
    ...(scene.slides ? { slides: scene.slides } : {}),
  }
  let json = JSON.stringify(payload)
  if (json.length > SCENE_LIMIT) {
    payload = {
      ...payload,
      elements: scene.elements.map((el) =>
        el.type === "stroke" ? { ...el, points: el.points.slice(0, 2) } : el,
      ),
    }
    json = JSON.stringify(payload)
  }
  if (json.length > SCENE_LIMIT) {
    const elements = (payload.elements as Element[]) ?? []
    let kept = elements.length
    while (kept > 1 && json.length > SCENE_LIMIT) {
      kept -= 1
      json = JSON.stringify({
        ...payload,
        elements: elements.slice(elements.length - kept),
        omittedBehind: elements.length - kept,
      })
    }
    json = json.slice(0, SCENE_LIMIT)
  }
  const extra = skill.trim()
    ? `\n\nDesign skill (apply this while you work; do not repeat it to the user):\n${skill.trim()}`
    : ""
  return `${SCHEMA}${extra}\n\nCurrent scene:\n${json}`
}

const INSTALL_HINT = '`window.purecanvas` is installed at page load. If it is missing, reload the editor once.'

function opList(input: unknown): unknown[] | null {
  if (Array.isArray(input)) return input
  if (isRecord(input) && Array.isArray(input.ops)) return input.ops
  // Accept a single operation object so `apply({ op: "add", ... })` works.
  if (isRecord(input) && typeof input.op === "string") return [input]
  return null
}

export interface ApplyOptions {
  /** Push a history entry before writing. Default true. */
  history?: boolean
}

export async function applyOps(input: unknown, options: ApplyOptions = {}): Promise<ApplyResult> {
  const list = opList(input)
  if (!list) {
    return {
      ok: false,
      applied: 0,
      errors: [
        {
          index: -1,
          message: 'Pass an array of operations, or a single { op: "..." } object. ' + INSTALL_HINT,
        },
      ],
      createdIds: [],
    }
  }
  // `view` and `search` are chat-only requests, so they do not count toward
  // the edit limit or get applied.
  const actionable = list.filter(
    (item) => !(isRecord(item) && (item.op === "view" || item.op === "search")),
  ).length
  if (actionable > MAX_OPS) {
    return {
      ok: false,
      applied: 0,
      errors: [{ index: -1, message: `At most ${MAX_OPS} operations at once.` }],
      createdIds: [],
    }
  }

  const images = new Map<number, Blob | string>()
  await Promise.all(
    list.map(async (item, index) => {
      if (!isRecord(item) || item.op !== "image") return
      const href = imageHref(item.href)
      if (!href) {
        images.set(index, "Image URL must be an https or data:image URL.")
        return
      }
      try {
        images.set(index, await fetchImageBlob(href))
      } catch {
        images.set(index, "Couldn't fetch that image. Use a direct image URL from a search result.")
      }
    }),
  )

  const doc = useDoc.getState()
  let elements = structuredClone(doc.elements)
  let artboard = structuredClone(doc.artboard)
  const errors: ApplyIssue[] = []
  const createdIds: string[] = []
  let selection: string[] | null = null
  let applied = 0
  let dirty = false

  const fail = (index: number, message: string) => errors.push({ index, message })
  const changed = () => {
    applied += 1
    dirty = true
  }

  for (let index = 0; index < list.length; index++) {
    const raw = list[index]
    if (!isRecord(raw) || typeof raw.op !== "string") {
      fail(index, "Each operation needs an op name.")
      continue
    }
    // `view` and `search` are handled by the in-app chat loop, never here.
    if (raw.op === "view" || raw.op === "search") continue
    if (raw.op === "update") {
      const patch = isRecord(raw.patch) ? raw.patch : omit(raw, ["op", "id"])
      const result = applyUpdate(elements, artboard, raw.id, patch)
      if (result === "noop") continue
      if (result !== "ok") fail(index, result)
      else changed()
      continue
    }
    if (raw.op === "align") {
      const allowed = new Set([
        "op",
        "ids",
        "id",
        "slide",
        "horizontal",
        "vertical",
        "margin",
        "offsetX",
        "offsetY",
      ])
      const unknown = Object.keys(raw).find((key) => !allowed.has(key))
      if (unknown) {
        fail(index, `Unknown field "${unknown}".`)
        continue
      }
      const ids = idList(raw.ids, raw.id)
      if (!Array.isArray(ids)) {
        fail(index, ids.error)
        continue
      }
      const found = requireIds(elements, ids)
      if (typeof found === "string") {
        fail(index, found)
        continue
      }
      if (!artboard.enabled) {
        fail(index, "Turn on the canvas area before aligning to it.")
        continue
      }
      const horizontal = raw.horizontal ?? "center"
      const vertical = raw.vertical ?? "center"
      if (horizontal !== "left" && horizontal !== "center" && horizontal !== "right") {
        fail(index, "horizontal must be left, center, or right.")
        continue
      }
      if (vertical !== "top" && vertical !== "center" && vertical !== "bottom") {
        fail(index, "vertical must be top, center, or bottom.")
        continue
      }
      const margin = raw.margin == null ? 0 : num(raw.margin, 0, 10_000)
      const offsetX = raw.offsetX == null ? 0 : num(raw.offsetX, -1e6, 1e6)
      const offsetY = raw.offsetY == null ? 0 : num(raw.offsetY, -1e6, 1e6)
      if (margin == null || offsetX == null || offsetY == null) {
        fail(index, "Invalid alignment offset.")
        continue
      }
      let targetFrame: Bounds | null = null
      if ("slide" in raw) {
        const target = slideValue(raw.slide, artboard)
        if (target == null) {
          fail(index, "Invalid slide.")
          continue
        }
        targetFrame = slideFrame(artboard, target)
      } else {
        const bounds = unionBoundsOf(found.map((el) => getBounds(el)))
        const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
        const total = slideTotal(artboard)
        for (let i = 0; i < total; i++) {
          const frame = slideFrame(artboard, i)
          if (
            center.x >= frame.x &&
            center.x <= frame.x + frame.width &&
            center.y >= frame.y &&
            center.y <= frame.y + frame.height
          ) {
            targetFrame = frame
            break
          }
        }
        if (!targetFrame) targetFrame = slideFrame(artboard, 0)
      }
      const bounds = unionBoundsOf(found.map((el) => getBounds(el)))
      let dx = offsetX
      let dy = offsetY
      if (horizontal === "left") dx += targetFrame.x + margin - bounds.x
      else if (horizontal === "right") {
        dx += targetFrame.x + targetFrame.width - margin - (bounds.x + bounds.width)
      } else dx += targetFrame.x + (targetFrame.width - bounds.width) / 2 - bounds.x
      if (vertical === "top") dy += targetFrame.y + margin - bounds.y
      else if (vertical === "bottom") {
        dy += targetFrame.y + targetFrame.height - margin - (bounds.y + bounds.height)
      } else dy += targetFrame.y + (targetFrame.height - bounds.height) / 2 - bounds.y
      if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) continue
      const idSet = new Set(ids)
      elements = elements.map((el) => (idSet.has(el.id) ? translateElement(el, dx, dy) : el))
      changed()
      continue
    }
    if (raw.op === "add") {
      const hasSlide = "slide" in raw
      const targetSlide = hasSlide ? slideValue(raw.slide, artboard) : null
      if (hasSlide && targetSlide == null) {
        fail(index, "Invalid slide.")
        continue
      }
      const source = isRecord(raw.element) ? raw.element : omit(raw, ["op", "layer", "slide"])
      const built = buildElement(source, elements)
      if (typeof built === "string") {
        fail(index, built)
        continue
      }
      const hasLayer = "layer" in raw
      const layerValue = hasLayer ? num(raw.layer, 0, 100_000) : null
      if (hasLayer && layerValue == null) {
        fail(index, "Invalid layer.")
        continue
      }
      let placed = built
      if (targetSlide != null) {
        const frame = slideFrame(artboard, targetSlide)
        placed =
          "x" in source || "y" in source
            ? translateElement(built, frame.x, frame.y)
            : moveToSlide(built, artboard, targetSlide)
      }
      if (layerValue == null) elements.push(placed)
      else elements.splice(Math.min(Math.floor(layerValue), elements.length), 0, placed)
      createdIds.push(placed.id)
      selection = [...(selection ?? []), placed.id]
      changed()
      continue
    }
    if (raw.op === "remove" || raw.op === "duplicate" || raw.op === "reorder" || raw.op === "group" || raw.op === "ungroup") {
      const ids = idList(raw.ids, raw.id)
      if (!Array.isArray(ids)) {
        fail(index, ids.error)
        continue
      }
      const found = requireIds(elements, ids)
      if (typeof found === "string") {
        fail(index, found)
        continue
      }
      if (raw.op === "remove") {
        const drop = new Set(ids)
        elements = dissolveSingletonGroups(elements.filter((el) => !drop.has(el.id)))
        changed()
        continue
      }
      if (raw.op === "duplicate") {
        const copies = remapGroupIds(
          found.map((el) => {
            const copy = translateElement(structuredClone(el), 24, 24)
            copy.id = uid()
            return copy
          }),
          () => uid("grp"),
        )
        elements = dissolveSingletonGroups([...elements, ...copies])
        const copyIds = copies.map((el) => el.id)
        createdIds.push(...copyIds)
        selection = copyIds
        changed()
        continue
      }
      if (raw.op === "reorder") {
        if (raw.dir !== "up" && raw.dir !== "down" && raw.dir !== "top" && raw.dir !== "bottom") {
          fail(index, "Reorder dir must be up, down, top, or bottom.")
          continue
        }
        const next = reorderElements(elements, ids, raw.dir)
        if (next.every((el, i) => el.id === elements[i]?.id)) continue
        elements = next
        changed()
        continue
      }
      if (raw.op === "group") {
        if (ids.length < 2) {
          fail(index, "Group needs at least two elements.")
          continue
        }
        const name = raw.name == null ? "Group" : textValue(raw.name, 80)
        if (!name) {
          fail(index, "Invalid group name.")
          continue
        }
        const gid = uid("grp")
        const idSet = new Set(ids)
        const members = elements
          .filter((el) => idSet.has(el.id))
          .map((el) => ({ ...el, groupId: gid, groupName: name }))
        const others = dissolveSingletonGroups(elements.filter((el) => !idSet.has(el.id)))
        const front = elements.findLastIndex((el) => idSet.has(el.id))
        const before = elements.slice(0, front).filter((el) => !idSet.has(el.id)).length
        elements = [...others.slice(0, before), ...members, ...others.slice(before)]
        selection = members.map((el) => el.id)
        changed()
        continue
      }
      const groupIds = new Set(found.filter((el) => el.groupId).map((el) => el.groupId as string))
      if (groupIds.size === 0) {
        fail(index, "Those elements are not grouped.")
        continue
      }
      elements = elements.map((el) => {
        if (!el.groupId || !groupIds.has(el.groupId)) return el
        const next = { ...el }
        delete next.groupId
        delete next.groupName
        return next
      })
      changed()
      continue
    }
    if (raw.op === "artboard") {
      const patch = isRecord(raw.patch) ? raw.patch : omit(raw, ["op"])
      const unknown = Object.keys(patch).find((key) => !ARTBOARD_FIELDS.has(key))
      if (unknown) {
        fail(index, `Unknown field "${unknown}".`)
        continue
      }
      if (Object.keys(patch).length === 0) {
        fail(index, "Artboard patch is empty.")
        continue
      }
      const next: Partial<Artboard> = { ...artboard }
      let invalid = ""
      for (const [key, value] of Object.entries(patch)) {
        if (key === "enabled" || key === "slides") {
          if (typeof value !== "boolean") invalid = `Invalid ${key}.`
          else next[key] = value
        } else if (key === "background") {
          if (value === null) next.background = null
          else {
            const color = textValue(value, 40)
            if (!color) invalid = "Invalid background."
            else next.background = color
          }
        } else if (key === "slideAxis") {
          if (value !== "horizontal" && value !== "vertical") invalid = "Invalid slideAxis."
          else next.slideAxis = value
        } else if (key === "x" || key === "y") {
          const n = num(value, -1e6, 1e6)
          if (n == null) invalid = `Invalid ${key}.`
          else next[key] = n
        } else if (key === "width" || key === "height" || key === "slideCount") {
          const n = num(value, 1, 20000)
          if (n == null) invalid = `Invalid ${key}.`
          else next[key] = n
        }
        if (invalid) break
      }
      if (invalid) {
        fail(index, invalid)
        continue
      }
      const normalized = normalizeArtboard(next)
      if (JSON.stringify(normalized) === JSON.stringify(artboard)) continue
      artboard = normalized
      changed()
      continue
    }
    if (raw.op === "svg") {
      const allowed = new Set(["op", "markup", "x", "y", "width", "height", "id", "name", "opacity", "rotation", "slide", "layer", "shadow"])
      const unknown = Object.keys(raw).find((key) => !allowed.has(key))
      if (unknown) {
        fail(index, `Unknown field "${unknown}".`)
        continue
      }
      if (typeof raw.markup !== "string") {
        fail(index, "SVG markup is required.")
        continue
      }
      const clean = sanitizeSvgMarkup(raw.markup)
      if (!clean) {
        fail(index, "SVG markup could not be used.")
        continue
      }
      const id = freshId(raw.id, elements)
      if (typeof id !== "string") {
        fail(index, id.error)
        continue
      }
      const width = raw.width == null ? 240 : num(raw.width, 1, 20000)
      const height = raw.height == null ? 180 : num(raw.height, 1, 20000)
      const offsetX = raw.x == null ? null : num(raw.x, -1e6, 1e6)
      const offsetY = raw.y == null ? null : num(raw.y, -1e6, 1e6)
      const opacity = raw.opacity == null ? 1 : num(raw.opacity, 0, 1)
      const rotation = raw.rotation == null ? 0 : num(raw.rotation, -3600, 3600)
      if (
        width == null ||
        height == null ||
        (raw.x != null && offsetX == null) ||
        (raw.y != null && offsetY == null) ||
        opacity == null ||
        rotation == null
      ) {
        fail(index, "Invalid SVG box.")
        continue
      }
      const hasSlide = "slide" in raw
      const targetSlide = hasSlide ? slideValue(raw.slide, artboard) : null
      if (hasSlide && targetSlide == null) {
        fail(index, "Invalid slide.")
        continue
      }
      const hasLayer = "layer" in raw
      const layerValue = hasLayer ? num(raw.layer, 0, 100_000) : null
      if (hasLayer && layerValue == null) {
        fail(index, "Invalid layer.")
        continue
      }
      const center = viewCenter()
      const frame = targetSlide == null ? null : slideFrame(artboard, targetSlide)
      const x = frame ? frame.x + (offsetX ?? (frame.width - width) / 2) : (offsetX ?? center.x - width / 2)
      const y = frame ? frame.y + (offsetY ?? (frame.height - height) / 2) : (offsetY ?? center.y - height / 2)
      const name = raw.name == null ? undefined : textValue(raw.name, 80)
      if (raw.name != null && !name) {
        fail(index, "Invalid name.")
        continue
      }
      const shadow =
        "shadow" in raw ? parseShadow(raw.shadow) : (useUI.getState().defaults.shadow ?? null)
      if (shadow === "bad") {
        fail(index, "Invalid shadow.")
        continue
      }
      const element = {
        id,
        type: "svg" as const,
        markup: clean.markup,
        viewBox: clean.viewBox,
        x,
        y,
        width,
        height,
        rotation,
        opacity,
        name: name || undefined,
        shadow,
      }
      if (layerValue == null) elements.push(element)
      else elements.splice(Math.min(Math.floor(layerValue), elements.length), 0, element)
      createdIds.push(id)
      selection = [...(selection ?? []), id]
      changed()
      continue
    }
    if (raw.op === "image") {
      const allowed = new Set([
        "op",
        "href",
        "x",
        "y",
        "width",
        "height",
        "id",
        "name",
        "slide",
        "layer",
        "opacity",
        "rotation",
        "radius",
        "stroke",
        "strokeWidth",
        "shadow",
      ])
      const unknown = Object.keys(raw).find((key) => !allowed.has(key))
      if (unknown) {
        fail(index, `Unknown field "${unknown}".`)
        continue
      }
      const loaded = images.get(index)
      if (typeof loaded === "string") {
        fail(index, loaded)
        continue
      }
      if (!loaded) {
        fail(index, "Couldn't fetch that image. Use a direct image URL from a search result.")
        continue
      }
      const id = freshId(raw.id, elements)
      if (typeof id !== "string") {
        fail(index, id.error)
        continue
      }
      const projectId = useDoc.getState().projectId
      if (!projectId) {
        fail(index, "No project is open.")
        continue
      }
      const offsetX = raw.x == null ? null : num(raw.x, -1e6, 1e6)
      const offsetY = raw.y == null ? null : num(raw.y, -1e6, 1e6)
      const width = raw.width == null ? null : num(raw.width, 1, 20000)
      const height = raw.height == null ? null : num(raw.height, 1, 20000)
      if ((raw.x != null && offsetX == null) || (raw.y != null && offsetY == null) || (raw.width != null && width == null) || (raw.height != null && height == null)) {
        fail(index, "Invalid image box.")
        continue
      }
      const hasSlide = "slide" in raw
      const targetSlide = hasSlide ? slideValue(raw.slide, artboard) : null
      if (hasSlide && targetSlide == null) {
        fail(index, "Invalid slide.")
        continue
      }
      const hasLayer = "layer" in raw
      const layerValue = hasLayer ? num(raw.layer, 0, 100_000) : null
      if (hasLayer && layerValue == null) {
        fail(index, "Invalid layer.")
        continue
      }
      const name = raw.name == null ? "image" : textValue(raw.name, 80)
      if (!name) {
        fail(index, "Invalid name.")
        continue
      }
      try {
        const center = viewCenter()
        const frame = targetSlide == null ? null : slideFrame(artboard, targetSlide)
        const x = frame ? frame.x + (offsetX ?? (frame.width - (width ?? 0)) / 2) : offsetX
        const y = frame ? frame.y + (offsetY ?? (frame.height - (height ?? 0)) / 2) : offsetY
        const image = await createImageElement(projectId, loaded, {
          x: (x ?? center.x) + (width ?? 0) / 2,
          y: (y ?? center.y) + (height ?? 0) / 2,
        }, name)
        image.id = id
        if (width != null) image.width = width
        if (height != null) image.height = height
        image.x = x ?? center.x - image.width / 2
        image.y = y ?? center.y - image.height / 2
        const defaults = useUI.getState().defaults
        image.stroke = defaults.imageStroke
        image.strokeWidth = defaults.imageStrokeWidth
        image.shadow = defaults.shadow ?? null
        const extras: Record<string, unknown> = {}
        for (const key of ["opacity", "rotation", "radius", "stroke", "strokeWidth", "shadow"]) {
          if (key in raw) extras[key] = raw[key]
        }
        if (Object.keys(extras).length > 0) {
          const problem = applyPatch(image, extras)
          if (problem) {
            fail(index, problem)
            continue
          }
        }
        if (layerValue == null) elements.push(image)
        else elements.splice(Math.min(Math.floor(layerValue), elements.length), 0, image)
        createdIds.push(image.id)
        selection = [...(selection ?? []), image.id]
        changed()
      } catch {
        fail(index, "Couldn't store that image.")
      }
      continue
    }
    fail(index, `Unknown operation "${raw.op}".`)
  }

  if (dirty) {
    if (options.history !== false) useDoc.getState().pushHistory()
    useDoc.setState({ elements: dissolveSingletonGroups(elements), artboard })
    const alive = new Set(useDoc.getState().elements.map((el) => el.id))
    const current = useUI.getState().selectedIds.filter((id) => alive.has(id))
    useUI.getState().setSelection((selection ?? current).filter((id) => alive.has(id)))
  }

  return { ok: errors.length === 0, applied, errors, createdIds }
}
