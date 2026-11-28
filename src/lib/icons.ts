import { icons as lucideIcons, type LucideIcon } from "lucide-react"

export const LUCIDE_NAMES: string[] = Object.keys(lucideIcons).sort((a, b) =>
  a.localeCompare(b)
)

export function getLucideIcon(name: string): LucideIcon | undefined {
  const icons = lucideIcons as Record<string, LucideIcon>
  // Guard against prototype keys like "__proto__" / "constructor".
  return Object.prototype.hasOwnProperty.call(icons, name) ? icons[name] : undefined
}

export interface MaterialIconData {
  viewBox: string
  inner: string
}

const materialCache = new Map<string, MaterialIconData | null>()
const materialPending = new Map<string, Promise<MaterialIconData | null>>()

const MATERIAL_HOST = "https://fonts.gstatic.com/s/i/short-term/release"

// Material icon names are simple identifiers; reject anything else before it
// is interpolated into the upstream URL.
const MATERIAL_NAME_RE = /^[a-z0-9_]+$/i

const DANGEROUS_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "link",
  "meta",
  "base",
])

const MAX_SVG_MARKUP = 100_000

function isSafeLocalSvgRef(value: string): boolean {
  if (value.startsWith("#")) return true
  return /^data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(value)
}

function stripDangerousAttributes(node: globalThis.Element, allowRemote: boolean): void {
  for (const attr of Array.from(node.attributes)) {
    const attrName = attr.name.toLowerCase()
    const raw = attr.value.trim()
    const value = raw.toLowerCase()
    if (attrName.startsWith("on")) {
      node.removeAttribute(attr.name)
      continue
    }
    if (
      attrName === "style" &&
      /javascript:|expression\s*\(|@import|url\s*\(/i.test(raw)
    ) {
      node.removeAttribute(attr.name)
      continue
    }
    const isUrl = attrName === "href" || attrName === "xlink:href" || attrName === "src"
    if (!isUrl) continue
    if (/^(?:javascript|vbscript|data:text\/html):/.test(value)) {
      node.removeAttribute(attr.name)
      continue
    }
    if (!allowRemote && !isSafeLocalSvgRef(raw)) node.removeAttribute(attr.name)
  }
}

function sanitizeSvgTree(svg: SVGSVGElement, allowRemote: boolean): void {
  stripDangerousAttributes(svg, allowRemote)
  for (const node of Array.from(svg.querySelectorAll("*"))) {
    if (DANGEROUS_SVG_ELEMENTS.has(node.tagName.toLowerCase())) {
      node.remove()
      continue
    }
    stripDangerousAttributes(node, allowRemote)
  }
}

/**
 * Defense in depth for third-party SVG. Material icon markup is injected with
 * dangerouslySetInnerHTML, so strip anything that could execute or navigate.
 */
function sanitizeSvgInner(svg: SVGSVGElement): string {
  sanitizeSvgTree(svg, true)
  return svg.innerHTML
}

export interface SanitizedSvg {
  /** Inner markup of the SVG, safe to inject. */
  markup: string
  viewBox: string
}

/**
 * Parse agent or user SVG into inner markup. Remote URLs are removed so the
 * canvas does not request them. Returns null when the markup is empty or invalid.
 */
export function sanitizeSvgMarkup(source: string): SanitizedSvg | null {
  if (typeof source !== "string") return null
  const trimmed = source.trim()
  if (!trimmed || trimmed.length > MAX_SVG_MARKUP) return null
  const wrapped = /<svg[\s>]/i.test(trimmed)
    ? trimmed
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${trimmed}</svg>`
  const doc = new DOMParser().parseFromString(wrapped, "image/svg+xml")
  if (doc.querySelector("parsererror")) return null
  const svg = doc.querySelector("svg")
  if (!svg) return null
  sanitizeSvgTree(svg, false)
  const markup = svg.innerHTML.trim()
  if (!markup) return null
  const viewBox = svg.getAttribute("viewBox")?.trim()
  const width = Number(svg.getAttribute("width"))
  const height = Number(svg.getAttribute("height"))
  const box =
    viewBox && /^[\d.\s,+-]+$/.test(viewBox)
      ? viewBox
      : Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
        ? `0 0 ${width} ${height}`
        : "0 0 100 100"
  return { markup, viewBox: box }
}

export async function loadMaterialIcon(
  name: string,
  opts: { filled?: boolean; rounded?: boolean } = {}
): Promise<MaterialIconData | null> {
  const family = opts.rounded ? "materialsymbolsrounded" : "materialsymbolsoutlined"
  const variant = opts.filled ? "fill1" : "default"
  if (!MATERIAL_NAME_RE.test(name)) return null
  const key = `${family}/${variant}/${name}`
  if (materialCache.has(key)) return materialCache.get(key) ?? null
  if (materialPending.has(key)) return materialPending.get(key) ?? null

  const promise = (async (): Promise<MaterialIconData | null> => {
    try {
      const res = await fetch(`${MATERIAL_HOST}/${family}/${name}/${variant}/24px.svg`)
      // Only cache definitive misses; a 5xx or a dropped connection may be
      // transient, and caching those would blank the icon for the session.
      if (!res.ok) {
        if (res.status === 404 || res.status === 410) materialCache.set(key, null)
        return null
      }
      const text = await res.text()
      const doc = new DOMParser().parseFromString(text, "image/svg+xml")
      const svg = doc.querySelector("svg")
      if (!svg) {
        // A 200 that isn't SVG won't get better by retrying.
        materialCache.set(key, null)
        return null
      }
      const viewBox = svg.getAttribute("viewBox") ?? "0 -960 960 960"
      const inner = sanitizeSvgInner(svg)
      const data = { viewBox, inner }
      materialCache.set(key, data)
      return data
    } catch {
      // Transient network failure — don't cache, let the next render retry.
      return null
    } finally {
      materialPending.delete(key)
    }
  })()

  materialPending.set(key, promise)
  return promise
}

const MATERIAL_NAMES_RAW: string[] = [
  "home", "search", "settings", "favorite", "star", "delete", "edit", "add",
  "close", "check", "arrow_forward", "arrow_back", "arrow_upward",
  "arrow_downward", "menu", "more_vert", "more_horiz", "person", "group",
  "lock", "lock_open", "visibility", "visibility_off", "cloud", "cloud_upload",
  "download", "upload", "share", "link", "attachment", "image", "photo_camera",
  "videocam", "mic", "music_note", "movie", "play_arrow", "pause", "stop",
  "skip_next", "skip_previous", "volume_up", "volume_off", "notifications",
  "mail", "chat", "call", "send", "inbox", "drafts", "schedule", "calendar_today",
  "event", "location_on", "map", "navigation", "explore", "public", "language",
  "translate", "school", "work", "business", "store", "shopping_cart",
  "shopping_bag", "payment", "credit_card", "receipt", "local_offer",
  "card_giftcard", "redeem", "inventory", "category", "dashboard", "insights",
  "analytics", "trending_up", "trending_down", "bar_chart", "pie_chart",
  "show_chart", "timeline", "speed", "bolt", "flash_on", "lightbulb",
  "psychology", "emoji_objects", "auto_awesome", "star_half", "bookmark",
  "label", "flag", "check_circle", "cancel", "error", "warning", "info", "help",
  "report", "verified", "shield", "security", "fingerprint", "key", "password",
  "badge", "account_circle", "face", "mood", "sentiment_satisfied", "thumb_up",
  "thumb_down", "pets", "eco", "forest", "park", "wb_sunny", "nightlight",
  "cloudy", "water_drop", "local_fire_department", "ac_unit", "air",
  "flight", "directions_car", "directions_bike", "train", "directions_bus",
  "local_shipping", "two_wheeler", "pedal_bike", "sailing", "anchor",
  "restaurant", "local_cafe", "local_bar", "fastfood", "cake", "icecream",
  "fitness_center", "sports_soccer", "sports_basketball", "sports_tennis",
  "sports_esports", "casino", "theater_comedy", "celebration", "cake",
  "brush", "palette", "draw", "format_paint", "color_lens", "texture",
  "design_services", "architecture", "straighten", "crop", "rotate_right",
  "flip", "layers", "grid_on", "apps", "widgets", "extension", "code", "terminal",
  "data_object", "storage", "memory", "dns", "router", "wifi", "bluetooth",
  "battery_full", "power", "usb", "keyboard", "mouse", "print", "scanner",
  "computer", "laptop", "phone_iphone", "tablet", "watch", "tv", "speaker",
  "headphones", "gamepad", "smart_toy", "rocket_launch", "science", "biotech",
  "medication", "health_and_safety", "monitor_heart", "psychology_alt",
  "construction", "handyman", "build", "engineering", "agriculture",
  "water", "energy", "solar_power", "wind_power", "recycling", "compost",
  "volunteer_activism", "diversity_3", "diversity_1", "interests", "loyalty",
  "diamond", "workspace_premium", "military_tech", "trophy", "sports_score",
  "emoji_events", "workspace_premium", "cake", "cookie", "local_pizza",
  "lunch_dining", "dinner_dining", "brunch_dining", "ramen_dining", "set_meal",
]

export const MATERIAL_NAMES: string[] = Array.from(new Set(MATERIAL_NAMES_RAW))
