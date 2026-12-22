const MAX_NAME = 64

/**
 * The error's name, capped at `MAX_NAME` chars, or `UnknownError`. Never throws: a hostile or missing
 * name must not change the outcome of the call being observed.
 */
export const errorNameOf = (err: unknown): string => {
  try {
    if (err instanceof Error && typeof err.name === 'string')
      return err.name.slice(0, MAX_NAME) || 'UnknownError'
  } catch {
    // fall through
  }
  return 'UnknownError'
}
