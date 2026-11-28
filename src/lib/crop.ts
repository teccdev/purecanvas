import { DEG, rotatePoint, type Point } from "./geometry"
import { handleToAnchor } from "./transform"
import type { ImageElement } from "./types"

export interface ImageCrop {
  x: number
  y: number
  width: number
  height: number
}

const MIN_SOURCE = 1

function sourceSize(el: ImageElement): { width: number; height: number } {
  return {
    width: Math.max(1, el.naturalWidth || el.width),
    height: Math.max(1, el.naturalHeight || el.height),
  }
}

/** The visible source window. Missing or invalid crops show the whole image. */
export function imageCrop(el: ImageElement): ImageCrop {
  const source = sourceSize(el)
  const crop = el.crop
  if (!crop || !(crop.width > 0) || !(crop.height > 0)) {
    return { x: 0, y: 0, width: source.width, height: source.height }
  }
  const width = Math.min(source.width, crop.width)
  const height = Math.min(source.height, crop.height)
  return {
    x: Math.min(Math.max(0, crop.x), source.width - width),
    y: Math.min(Math.max(0, crop.y), source.height - height),
    width,
    height,
  }
}

export function isFullCrop(el: ImageElement, crop: ImageCrop): boolean {
  const source = sourceSize(el)
  return (
    crop.x <= 0.5 &&
    crop.y <= 0.5 &&
    crop.width >= source.width - 0.5 &&
    crop.height >= source.height - 0.5
  )
}

/** Where the full source sits in element space so `crop` fills the box. */
export function imagePlacement(el: ImageElement): { x: number; y: number; width: number; height: number } {
  const crop = imageCrop(el)
  const source = sourceSize(el)
  const scaleX = el.width / crop.width
  const scaleY = el.height / crop.height
  return {
    x: -crop.x * scaleX,
    y: -crop.y * scaleY,
    width: source.width * scaleX,
    height: source.height * scaleY,
  }
}

function withCrop(el: ImageElement, crop: ImageCrop): ImageElement {
  if (isFullCrop(el, crop)) {
    const next = { ...el }
    delete next.crop
    return next
  }
  return { ...el, crop }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Drag a crop handle. The source stays at the same scale and the opposite
 * edge stays put, so dragging inward hides that side of the photo.
 */
export function resizeImageCrop(el: ImageElement, handle: string, pointer: Point): ImageElement {
  const crop = imageCrop(el)
  const sx = crop.width / el.width
  const sy = crop.height / el.height
  const w0 = el.width
  const h0 = el.height
  const center = { x: el.x + w0 / 2, y: el.y + h0 / 2 }
  const p = rotatePoint(pointer, center, -el.rotation * DEG)
  const { ax, ay } = handleToAnchor(handle)

  let dLeft = 0
  let dRight = 0
  let dTop = 0
  let dBottom = 0
  if (ax === 1) dRight = p.x - (el.x + w0)
  else if (ax === -1) dLeft = p.x - el.x
  if (ay === 1) dBottom = p.y - (el.y + h0)
  else if (ay === -1) dTop = p.y - el.y

  if (ax === -1) {
    dLeft = clamp(dLeft, -crop.x / sx, (crop.width - MIN_SOURCE) / sx)
  }
  if (ax === 1) {
    const room = sourceSize(el).width - (crop.x + crop.width)
    dRight = clamp(dRight, -(crop.width - MIN_SOURCE) / sx, room / sx)
  }
  if (ay === -1) {
    dTop = clamp(dTop, -crop.y / sy, (crop.height - MIN_SOURCE) / sy)
  }
  if (ay === 1) {
    const room = sourceSize(el).height - (crop.y + crop.height)
    dBottom = clamp(dBottom, -(crop.height - MIN_SOURCE) / sy, room / sy)
  }

  const width = Math.max(1, w0 + dRight - dLeft)
  const height = Math.max(1, h0 + dBottom - dTop)
  const newLeft = el.x + dLeft
  const newTop = el.y + dTop
  const axisCenter = { x: newLeft + width / 2, y: newTop + height / 2 }
  const worldCenter = rotatePoint(axisCenter, center, el.rotation * DEG)
  return withCrop(
    {
      ...el,
      x: worldCenter.x - width / 2,
      y: worldCenter.y - height / 2,
      width,
      height,
    },
    {
      x: crop.x + dLeft * sx,
      y: crop.y + dTop * sy,
      width: width * sx,
      height: height * sy,
    },
  )
}

/** Drag the photo inside its frame. `dx` and `dy` are the pointer movement in world units. */
export function panImageCrop(el: ImageElement, dx: number, dy: number): ImageElement {
  const crop = imageCrop(el)
  const local = rotatePoint({ x: dx, y: dy }, { x: 0, y: 0 }, -el.rotation * DEG)
  const sx = crop.width / el.width
  const sy = crop.height / el.height
  const source = sourceSize(el)
  return withCrop(el, {
    ...crop,
    x: clamp(crop.x - local.x * sx, 0, Math.max(0, source.width - crop.width)),
    y: clamp(crop.y - local.y * sy, 0, Math.max(0, source.height - crop.height)),
  })
}
