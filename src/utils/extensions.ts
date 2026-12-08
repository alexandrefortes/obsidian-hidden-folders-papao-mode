/**
 * Normalize raw user input into a clean list of file extensions.
 *
 * Accepts comma and/or whitespace-separated input; strips leading dots,
 * trims, lowercases, and removes duplicates while preserving first-seen order.
 *
 *   "md, canvas, .Base,,png  jpg" → ["md", "canvas", "base", "png", "jpg"]
 */
export const parseExtensions = (raw: string): string[] => {
    const seen = new Set<string>()
    const result: string[] = []
    for (const token of raw.split(/[\s,]+/)) {
        const normalized = token.replace(/^\.+/, '').trim().toLowerCase()
        if (!normalized) continue
        if (seen.has(normalized)) continue
        seen.add(normalized)
        result.push(normalized)
    }
    return result
}

/**
 * Returns true when a basename cannot be admitted as a file. The caller still
 * checks whether it is a directory worth traversing.
 */
export const extensionNotAllowed = (path: string, allowed: ReadonlySet<string>): boolean => {
    const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
    const dot = name.lastIndexOf('.')
    if (dot <= 0 || !/[^.\s]/u.test(name.slice(0, dot))) return true
    const ext = name.slice(dot + 1).toLowerCase()
    if (!ext || /\s/u.test(ext)) return true
    return allowed.size > 0 && !allowed.has(ext)
}
