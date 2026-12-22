import { errorNameOf } from './errorName'
import { logger } from './logger'
import { emitMetrics, serviceFromEnv } from '../metrics/emitMetrics'

/** A sentinel no real value can equal. */
const TIMEOUT = Symbol('timeout')

/** Even the log line must not escape. */
const warn = (label: string, errorName: string, countFailure: boolean): void => {
  try {
    const service = serviceFromEnv()
    if (countFailure && service) {
      emitMetrics(service, [{ name: 'ObservabilityWriteFailed', unit: 'Count', value: 1 }])
    }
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
  await run(label, fn, timeoutMs, true)
}

/**
 * Same guarantees as `safely`, for a best-effort read: the value, or undefined after a logged failure.
 * A failed read is not counted as `ObservabilityWriteFailed`.
 */
export const safelyRead = <T>(
  label: string,
  fn: () => Promise<T> | T,
  timeoutMs = 2000,
): Promise<T | undefined> => run(label, fn, timeoutMs, false)

/** `countFailure` also emits `ObservabilityWriteFailed` (D14), for writes only. */
const run = async <T>(
  label: string,
  fn: () => Promise<T> | T,
  timeoutMs: number,
  countFailure: boolean,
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
    if (result === TIMEOUT) warn(label, 'ObservabilityTimeout', countFailure)
    else return result
  } catch (err) {
    warn(label, errorNameOf(err), countFailure)
  } finally {
    clearTimeout(timer)
  }
  return undefined
}
