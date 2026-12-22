/**
 * The error's name, capped at `max` chars, or `UnknownError`. Never throws: a hostile or missing
 * name must not change the outcome of the call being observed.
 */
export const errorNameOf = (err: unknown, max = 64): string => {
  try {
    if (err instanceof Error && typeof err.name === 'string')
      return err.name.slice(0, max) || 'UnknownError'
  } catch {
    // fall through
  }
  return 'UnknownError'
}
