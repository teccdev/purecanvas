/**
 * Incremental reader for the `ops` array of a streaming `{ say, ops }` reply.
 * It yields each top-level operation as soon as its closing brace arrives, so
 * edits can be applied while the model is still writing the rest of the reply.
 */
export interface OpStream {
  push: (chunk: string) => Record<string, unknown>[]
  /** Number of complete operation objects seen so far. */
  readonly count: number
}

const OPS_KEY = /(?:^|[{,])\s*"ops"\s*:\s*\[/

export function createOpStream(): OpStream {
  let text = ""
  let arrayStart = -1
  let scan = 0
  let depth = 0
  let inString = false
  let escape = false
  let objectStart = -1
  let count = 0

  return {
    get count() {
      return count
    },
    push(chunk) {
      text += chunk
      if (arrayStart < 0) {
        const match = OPS_KEY.exec(text)
        if (!match) return []
        arrayStart = match.index + match[0].length
        scan = arrayStart
      }

      const ops: Record<string, unknown>[] = []
      for (let i = scan; i < text.length; i++) {
        const ch = text[i]
        if (inString) {
          if (escape) escape = false
          else if (ch === "\\") escape = true
          else if (ch === '"') inString = false
          continue
        }
        if (ch === '"') {
          inString = true
          continue
        }
        if (ch === "{") {
          if (depth === 0) objectStart = i
          depth += 1
          continue
        }
        if (ch === "}") {
          if (depth === 0) continue
          depth -= 1
          if (depth === 0 && objectStart >= 0) {
            const raw = text.slice(objectStart, i + 1)
            objectStart = -1
            try {
              const parsed = JSON.parse(raw) as unknown
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                ops.push(parsed as Record<string, unknown>)
                count += 1
              }
            } catch {
              /* an unusable operation is ignored; the final parse can retry */
            }
          }
          continue
        }
        if (ch === "]" && depth === 0) {
          // End of the ops array.
          scan = text.length
          return ops
        }
        if (depth === 0 && ch !== "," && !/\s/.test(ch)) {
          // A non-object value in the array: skip it.
          continue
        }
      }
      scan = text.length
      return ops
    },
  }
}
