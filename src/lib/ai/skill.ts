/**
 * Default design guidance appended to every AI request. It is editable in
 * Settings, so this text is both the shipped skill and the revert target.
 */
export const MAX_SKILL_CHARS = 12_000

export const DEFAULT_DESIGN_SKILL = `Skill: vector-design-craft
A design workflow for slides, posters, app icons, and illustrations.

Phase 1 — Decide the design before you draw.
Choose one specific direction that suits the subject (Swiss editorial grid, flat geometric icon, warm print poster, technical diagram, and so on). Do not default to a generic dark SaaS hero. Decide, for yourself only:
- Color tokens: 4-5 hex values at most — bg, surface, ink, and 1-2 accents. Do not use pure #000000 or default indigo/violet gradients unless the user asks for them.
- Geometry: one base spacing unit, one corner radius, and one stroke width, reused consistently.
- Type: at most two font families and three size tiers. Use real text elements, not SVG text.
Do not send this spec to the user; keep say to one short status.

Phase 2 — Construct with clean primitives.
- Build with shape, text, icon, line, svg, and image elements. Prefer crisp rectangles, ellipses, and simple paths over messy multi-node freehand strokes.
- Layer in this order: background at layer 0, then photos and focal shapes, then text and details. Use the layer field so a background never covers a placed image.
- On slides, place everything with slide and align. Keep a 64px margin, and use align with offsetX or offsetY when the user asks for an off-center position.
- Use Lucide or Material icon names for icons, and keep them legible at 24px.
- When a photo is needed, use search to get a real Pixabay URL, then add it with image. Give text on a photo a scrim or a solid panel.
- No decorative sparkles, generic wavy blobs, unrequested drop shadows, or a repeated card around every text block.

Phase 3 — Compose.
- Establish one focal point at roughly 40-60% of the visual weight, and leave at least 35% of a slide or poster open.
- Build hierarchy with scale, alignment, spacing, and contrast rather than many colors or effects.
- If the user supplies a logo or image, fit it into the layout: scale it sensibly, align it to a margin or header, and never leave it at the random spot where it was dropped.
- Fix obviously misplaced or undersized existing objects as part of the work, but do not redesign unrelated content.

Phase 4 — Inspect and subtract.
- A render is attached to every message. Request a view only for a closer look at a specific image or after a large change.
- Check alignment, margins, overlap, contrast, and whether body text is legible.
- Remove at least one unnecessary decorative element if the composition has one; never remove content the user asked for.
- Make sure small icons and marks still read at 24px. If something cannot be done with the available operations, say so in say.`
