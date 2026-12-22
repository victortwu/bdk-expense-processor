const fallbacks = new WeakSet<object>()

/** Tags a parser's fallback result so callers can tell it from a parsed one. Returns it unchanged. */
export const asParseFallback = <T extends object>(value: T): T => {
  fallbacks.add(value)
  return value
}

export const isParseFallback = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && fallbacks.has(value)
