import { logger } from './logger'

/**
 * Run a side-effect that must never affect the caller (observability writes). Any error, sync or
 * async, is logged once at WARN under `label` with the error name only (never the message, which
 * can echo document text), then swallowed. After `timeoutMs` it logs the same WARN with
 * `ObservabilityTimeout` and returns; `fn` is not cancelled, its late outcome is ignored.
 */
export const safely = async (label: string, fn: () => unknown, timeoutMs = 2000): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
    timer.unref()
  })
  try {
    // Wrapped so a synchronous throw from fn is handled like a rejection.
    const work = (async () => fn())()
    work.catch(() => undefined) // a late rejection after the timeout must not go unhandled
    if ((await Promise.race([work, timedOut])) === 'timeout') {
      logger.warn(label, { errorName: 'ObservabilityTimeout' })
    }
  } catch (err) {
    logger.warn(label, { errorName: err instanceof Error ? err.name : 'UnknownError' })
  } finally {
    clearTimeout(timer)
  }
}
