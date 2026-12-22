import { logger } from './logger'

/** A sentinel no real value can equal. */
const TIMEOUT = Symbol('timeout')

/** Even the log line must not escape. */
const warn = (label: string, errorName: string): void => {
  try {
    logger.warn(label, { errorName })
  } catch {
    // nothing left to report to
  }
}

/**
 * Run a side-effect that must never affect the caller (observability writes). Any error, sync or
 * async, is logged once at WARN under `label` with the error name only (never the message, which
 * can echo document text), then swallowed. After `timeoutMs` it logs the same WARN with
 * `ObservabilityTimeout` and returns; `fn` is not cancelled, its late outcome is ignored.
 */
export const safely = async (label: string, fn: () => unknown, timeoutMs = 2000): Promise<void> => {
  await safelyRead(label, fn, timeoutMs)
}

/** Same guarantees as `safely`, for a best-effort read: the value, or undefined after a logged failure. */
export const safelyRead = async <T>(
  label: string,
  fn: () => Promise<T> | T,
  timeoutMs = 2000,
): Promise<T | undefined> => {
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), timeoutMs)
  })
  try {
    // Wrapped so a synchronous throw from fn is handled like a rejection.
    const work = (async () => fn())()
    work.catch(() => undefined) // a late rejection after the timeout must not go unhandled
    const result = await Promise.race([work, timedOut])
    if (result === TIMEOUT) warn(label, 'ObservabilityTimeout')
    else return result
  } catch (err) {
    warn(label, err instanceof Error ? err.name : 'UnknownError')
  } finally {
    clearTimeout(timer)
  }
  return undefined
}
