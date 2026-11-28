import type { ShapeKind } from "./types"

interface Pt {
  x: number
  y: number
}

function straightPath(pts: Pt[]): string {
  return `M ${pts.map((p) => `${p.x} ${p.y}`).join(" L ")} Z`
}

/**
 * Fillet every corner of a polygon. The requested radius is reduced per corner
 * until the tangent points fit on the edges, including concave corners.
 */
function roundPolygon(pts: Pt[], radius: number): string {
  if (pts.length < 3 || radius <= 0) return straightPath(pts)
  const n = pts.length
  const angles = new Array<number>(n).fill(0)
  const cuts = new Array<number>(n).fill(0)
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n]
    const curr = pts[i]
    const next = pts[(i + 1) % n]
    const v1x = prev.x - curr.x
    const v1y = prev.y - curr.y
    const v2x = next.x - curr.x
    const v2y = next.y - curr.y
    const l1 = Math.hypot(v1x, v1y)
    const l2 = Math.hypot(v2x, v2y)
    if (l1 < 1e-6 || l2 < 1e-6) continue
    const dot = (v1x * v2x + v1y * v2y) / (l1 * l2)
    const alpha = Math.acos(Math.min(1, Math.max(-1, dot)))
    angles[i] = alpha
    const tan = Math.tan(alpha / 2)
    cuts[i] = tan > 1e-4 ? radius / tan : 0
  }

  const lens = pts.map((pt, i) => {
    const next = pts[(i + 1) % n]
    return Math.hypot(next.x - pt.x, next.y - pt.y)
  })
  for (let pass = 0; pass < n; pass++) {
    let changed = false
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      const sum = cuts[i] + cuts[j]
      if (sum > lens[i] && sum > 0) {
        const scale = (lens[i] * 0.999) / sum
        cuts[i] *= scale
        cuts[j] *= scale
        changed = true
      }
    }
    if (!changed) break
  }

  const starts: Pt[] = []
  const ends: Pt[] = []
  const radii: number[] = []
  const sweeps: number[] = []
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n]
    const curr = pts[i]
    const next = pts[(i + 1) % n]
    const l1 = Math.hypot(prev.x - curr.x, prev.y - curr.y) || 1
    const l2 = Math.hypot(next.x - curr.x, next.y - curr.y) || 1
    const d = cuts[i]
    starts.push({
      x: curr.x + ((prev.x - curr.x) / l1) * d,
      y: curr.y + ((prev.y - curr.y) / l1) * d,
    })
    ends.push({
      x: curr.x + ((next.x - curr.x) / l2) * d,
      y: curr.y + ((next.y - curr.y) / l2) * d,
    })
    const tan = Math.tan(angles[i] / 2)
    radii.push(tan > 1e-4 ? d * tan : 0)
    const cross = (curr.x - prev.x) * (next.y - curr.y) - (curr.y - prev.y) * (next.x - curr.x)
    sweeps.push(cross >= 0 ? 1 : 0)
  }

  let path = `M ${starts[0].x} ${starts[0].y}`
  for (let i = 0; i < n; i++) {
    const r = radii[i]
    if (r > 0.05) path += ` A ${r} ${r} 0 0 ${sweeps[i]} ${ends[i].x} ${ends[i].y}`
    else path += ` L ${pts[i].x} ${pts[i].y}`
    const next = starts[(i + 1) % n]
    path += ` L ${next.x} ${next.y}`
  }
  return `${path} Z`
}

function starPoints(w: number, h: number): Pt[] {
  const cx = w / 2
  const cy = h / 2
  const step = Math.PI / 5
  let rot = -Math.PI / 2
  const pts: Pt[] = []
  for (let i = 0; i < 5; i++) {
    pts.push({ x: cx + Math.cos(rot) * (w / 2), y: cy + Math.sin(rot) * (h / 2) })
    rot += step
    pts.push({ x: cx + Math.cos(rot) * (w / 2) * 0.4, y: cy + Math.sin(rot) * (h / 2) * 0.4 })
    rot += step
  }
  return pts
}

function hexagonPoints(w: number, h: number): Pt[] {
  const cx = w / 2
  const cy = h / 2
  const pts: Pt[] = []
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 6
    pts.push({ x: cx + (w / 2) * Math.cos(a), y: cy + (h / 2) * Math.sin(a) })
  }
  return pts
}

export function shapePath(kind: ShapeKind, w: number, h: number, radius = 0): string {
  switch (kind) {
    case "rect": {
      const r = Math.max(0, Math.min(radius, Math.min(w, h) / 2))
      if (r <= 0) return `M 0 0 H ${w} V ${h} H 0 Z`
      return [
        `M ${r} 0`,
        `H ${w - r}`,
        `A ${r} ${r} 0 0 1 ${w} ${r}`,
        `V ${h - r}`,
        `A ${r} ${r} 0 0 1 ${w - r} ${h}`,
        `H ${r}`,
        `A ${r} ${r} 0 0 1 0 ${h - r}`,
        `V ${r}`,
        `A ${r} ${r} 0 0 1 ${r} 0`,
        "Z",
      ].join(" ")
    }
    case "ellipse": {
      const rx = w / 2
      const ry = h / 2
      return [`M 0 ${ry}`, `A ${rx} ${ry} 0 1 1 ${w} ${ry}`, `A ${rx} ${ry} 0 1 1 0 ${ry}`, "Z"].join(" ")
    }
    case "triangle":
      return roundPolygon(
        [
          { x: w / 2, y: 0 },
          { x: w, y: h },
          { x: 0, y: h },
        ],
        radius,
      )
    case "diamond":
      return roundPolygon(
        [
          { x: w / 2, y: 0 },
          { x: w, y: h / 2 },
          { x: w / 2, y: h },
          { x: 0, y: h / 2 },
        ],
        radius,
      )
    case "hexagon":
      return roundPolygon(hexagonPoints(w, h), radius)
    case "star":
      return roundPolygon(starPoints(w, h), radius)
    default:
      return `M 0 0 H ${w} V ${h} H 0 Z`
  }
}
