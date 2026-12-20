import { logger } from './logger'

/**
 * Run a side-effect that must never affect the caller (observability writes). Any error, sync or
 * async, is logged once at WARN under `label` with the error name only (never the message, which
 * can echo document text), then swallowed.
 */
export const safely = async (label: string, fn: () => unknown): Promise<void> => {
  try {
    await fn()
  } catch (err) {
    logger.warn(label, { errorName: err instanceof Error ? err.name : 'UnknownError' })
  }
}
